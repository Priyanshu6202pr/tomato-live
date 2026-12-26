const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/db");
const redis = require("../../config/redis");
const dispatchQueue = require("../../config/dispatch-queue");
const { authenticate, requireRole } = require("../../middleware/authenticate");
const { publishOrderEvent } = require("../../services/tracking-events");
const { rateLimit } = require("../../middleware/rate-limit");

const router = Router();
const locationSchema = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).strict();
const availabilitySchema = z.object({ isOnline: z.boolean(), isAvailable: z.boolean() }).strict();
const GEO_KEY = "riders:locations";
const HEARTBEAT_PREFIX = "rider:last-seen:";
const LOCATION_TTL_SECONDS = Number(process.env.RIDER_LOCATION_TTL_SECONDS || 90);
const locationRateLimit = rateLimit({ name: "rider-location", limit: 15, windowSeconds: 60, identity: (req) => req.actor?.id || req.ip });

async function ensureRedis() {
    if (!redis.isOpen) await redis.connect();
}

async function ownedRider(req) {
    const rider = await prisma.rider.findUnique({ where: { id: req.params.id } });
    if (!rider) return { error: { status: 404, code: "RIDER_NOT_FOUND", message: "Rider not found" } };
    if (rider.userId !== req.actor.id) return { error: { status: 403, code: "FORBIDDEN", message: "You cannot manage this rider profile" } };
    return { rider };
}

router.post("/:id/availability", authenticate, requireRole("RIDER"), async (req, res, next) => {
    try {
        const input = availabilitySchema.parse(req.body);
        const result = await ownedRider(req);
        if (result.error) return next(result.error);
        const { rider } = result;
        if (input.isOnline && rider.verificationStatus !== "APPROVED") {
            return next({ status: 403, code: "RIDER_NOT_APPROVED", message: "Only an approved rider can go online" });
        }
        if (input.isAvailable && !input.isOnline) {
            return next({ status: 422, code: "INVALID_AVAILABILITY", message: "An offline rider cannot be available" });
        }
        const isAvailable = input.isOnline && input.isAvailable && rider.activeOrderCount < rider.capacity;
        const updated = await prisma.rider.update({
            where: { id: rider.id },
            data: { isOnline: input.isOnline, isAvailable },
            select: { id: true, isOnline: true, isAvailable: true, activeOrderCount: true, capacity: true },
        });
        return res.json({ rider: updated });
    } catch (error) { return next(error); }
});

router.post("/:id/location", authenticate, requireRole("RIDER"), locationRateLimit, async (req, res, next) => {
    try {
        const input = locationSchema.parse(req.body);
        const result = await ownedRider(req);
        if (result.error) return next(result.error);
        const { rider } = result;
        if (rider.verificationStatus !== "APPROVED" || !rider.isOnline) {
            return next({ status: 409, code: "RIDER_OFFLINE", message: "Go online as an approved rider before sending location" });
        }
        await ensureRedis();
        const seenAt = new Date();
        await redis.sendCommand(["GEOADD", GEO_KEY, String(input.lng), String(input.lat), rider.id]);
        await redis.set(`${HEARTBEAT_PREFIX}${rider.id}`, String(seenAt.getTime()), { EX: LOCATION_TTL_SECONDS });
        await prisma.rider.update({ where: { id: rider.id }, data: { lastSeenAt: seenAt } });
        const assignments = await prisma.deliveryAssignment.findMany({
            where: { riderId: rider.id, status: { in: ["ASSIGNED", "PICKED_UP"] } },
            select: { orderId: true },
        });
        await Promise.all(assignments.map(({ orderId }) => publishOrderEvent(orderId, {
            type: "rider.location",
            rider_id: rider.id,
            lat: input.lat,
            lng: input.lng,
            received_at: seenAt.toISOString(),
        })));
        return res.json({ rider_id: rider.id, location: input, received_at: seenAt.toISOString(), expires_in_seconds: LOCATION_TTL_SECONDS });
    } catch (error) { return next(error); }
});

router.get("/:id/offers", authenticate, requireRole("RIDER"), async (req, res, next) => {
    try {
        const result = await ownedRider(req);
        if (result.error) return next(result.error);
        const offers = await prisma.riderOffer.findMany({
            where: { riderId: result.rider.id, status: "PENDING", expiresAt: { gt: new Date() } },
            orderBy: { createdAt: "asc" },
            select: { id: true, orderId: true, expiresAt: true },
        });
        return res.json({ offers: offers.map((offer) => ({ offer_id: offer.id, order_id: offer.orderId, expires_at: offer.expiresAt })) });
    } catch (error) { return next(error); }
});

router.post("/:id/offers/:offerId/decline", authenticate, requireRole("RIDER"), async (req, res, next) => {
    try {
        const result = await ownedRider(req);
        if (result.error) return next(result.error);
        const rider = result.rider;
        const changed = await prisma.riderOffer.updateMany({
            where: { id: req.params.offerId, riderId: rider.id, status: "PENDING", expiresAt: { gt: new Date() } },
            data: { status: "DECLINED" },
        });
        if (changed.count !== 1) return next({ status: 409, code: "OFFER_NOT_ACTIVE", message: "Offer is missing, expired, or no longer pending" });
        const offer = await prisma.riderOffer.findUnique({ where: { id: req.params.offerId }, select: { orderId: true } });
        const jobId = `dispatch-next-${offer.orderId}-${req.params.offerId}`;
        await dispatchQueue.add("dispatch-next-rider", { orderId: offer.orderId }, { jobId });
        return res.json({ offer_id: req.params.offerId, status: "DECLINED", dispatch: "next rider queued" });
    } catch (error) { return next(error); }
});

router.post("/:id/offers/:offerId/accept", authenticate, requireRole("RIDER"), async (req, res, next) => {
    try {
        const result = await ownedRider(req);
        if (result.error) return next(result.error);
        const rider = result.rider;
        const accepted = await prisma.$transaction(async (tx) => {
            const offer = await tx.riderOffer.findUnique({ where: { id: req.params.offerId } });
            if (!offer || offer.riderId !== rider.id) throw Object.assign(new Error("Offer not found"), { status: 404, code: "OFFER_NOT_FOUND" });
            await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${offer.orderId} FOR UPDATE`;
            await tx.$queryRaw`SELECT id FROM "Rider" WHERE id = ${rider.id} FOR UPDATE`;
            const currentOffer = await tx.riderOffer.findUnique({ where: { id: offer.id } });
            const currentOrder = await tx.order.findUnique({ where: { id: offer.orderId }, select: { status: true, assignment: { select: { id: true } } } });
            const currentRider = await tx.rider.findUnique({ where: { id: rider.id } });
            if (currentOffer.status !== "PENDING" || currentOffer.expiresAt <= new Date()) {
                throw Object.assign(new Error("Offer is missing, expired, or no longer pending"), { status: 409, code: "OFFER_NOT_ACTIVE" });
            }
            if (currentOrder.status !== "READY" || currentOrder.assignment) {
                throw Object.assign(new Error("Order already has a rider or is no longer ready"), { status: 409, code: "ORDER_NOT_AVAILABLE" });
            }
            if (currentRider.verificationStatus !== "APPROVED" || !currentRider.isOnline || currentRider.activeOrderCount >= currentRider.capacity) {
                throw Object.assign(new Error("Rider is not eligible to accept another order"), { status: 409, code: "RIDER_NOT_AVAILABLE" });
            }
            const changed = await tx.riderOffer.updateMany({ where: { id: offer.id, status: "PENDING" }, data: { status: "ACCEPTED" } });
            if (changed.count !== 1) throw Object.assign(new Error("Offer was accepted by another request"), { status: 409, code: "OFFER_NOT_ACTIVE" });
            const assignment = await tx.deliveryAssignment.create({ data: { orderId: offer.orderId, riderId: rider.id }, select: { id: true, orderId: true, riderId: true, status: true, assignedAt: true } });
            const activeOrderCount = currentRider.activeOrderCount + 1;
            await tx.rider.update({ where: { id: rider.id }, data: { activeOrderCount, isAvailable: activeOrderCount < currentRider.capacity } });
            await tx.riderOffer.updateMany({ where: { orderId: offer.orderId, id: { not: offer.id }, status: "PENDING" }, data: { status: "SUPERSEDED" } });
            return assignment;
        });
        await publishOrderEvent(accepted.orderId, {
            type: "assignment.created",
            assignment_id: accepted.id,
            rider_id: rider.id,
            assigned_at: accepted.assignedAt.toISOString(),
        });
        return res.json({ assignment: accepted, order_status: "READY" });
    } catch (error) { return next(error); }
});

module.exports = router;

require("dotenv").config();
const { Worker } = require("bullmq");
const prisma = require("../config/db");
const redis = require("../config/redis");
const dispatchQueue = require("../config/dispatch-queue");
const { redisConnection } = require("../config/dispatch-queue");

const GEO_KEY = "riders:locations";
const HEARTBEAT_PREFIX = "rider:last-seen:";
const OFFER_TTL_SECONDS = Number(process.env.RIDER_OFFER_TTL_SECONDS || 30);
const RIDER_OFFLINE_AFTER_SECONDS = Number(process.env.RIDER_OFFLINE_AFTER_SECONDS || 60);
const DISPATCH_RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM || 10);

async function ensureRedis() {
    if (!redis.isOpen) await redis.connect();
}

function parseGeoResults(results) {
    if (!Array.isArray(results)) return [];
    return results.flatMap((row) => {
        if (!Array.isArray(row) || row.length < 2) return [];
        const id = String(row[0]);
        const distanceKm = Number(row[1]);
        return [{ id, distanceKm }];
    });
}

async function findNearbyEligibleRiders(order) {
    const restaurant = order.restaurant;
    if (restaurant.lat == null || restaurant.lng == null) return [];
    await ensureRedis();
    const raw = await redis.sendCommand([
        "GEOSEARCH", GEO_KEY, "FROMLONLAT", String(restaurant.lng), String(restaurant.lat),
        "BYRADIUS", String(DISPATCH_RADIUS_KM), "km", "ASC", "COUNT", "100", "WITHDIST",
    ]);
    const geoRiders = parseGeoResults(raw);
    if (!geoRiders.length) return [];
    const existingOffers = await prisma.riderOffer.findMany({ where: { orderId: order.id }, select: { riderId: true } });
    const alreadyOffered = new Set(existingOffers.map((offer) => offer.riderId));
    const profiles = await prisma.rider.findMany({
        where: {
            id: { in: geoRiders.map((rider) => rider.id).filter((id) => !alreadyOffered.has(id)) },
            verificationStatus: "APPROVED",
            isOnline: true,
            isAvailable: true,
        },
        select: { id: true, activeOrderCount: true, capacity: true },
    });
    const byId = new Map(profiles.map((profile) => [profile.id, profile]));
    const heartbeats = await redis.mGet(geoRiders.map((rider) => `${HEARTBEAT_PREFIX}${rider.id}`));
    const now = Date.now();
    return geoRiders.flatMap((rider, index) => {
        const profile = byId.get(rider.id);
        const lastSeen = Number(heartbeats[index]);
        if (!profile || profile.activeOrderCount >= profile.capacity || !Number.isFinite(lastSeen)) return [];
        if (now - lastSeen > RIDER_OFFLINE_AFTER_SECONDS * 1000) return [];
        return [{ ...profile, distanceKm: rider.distanceKm }];
    });
}

async function createNextOffer(orderId) {
    const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: { restaurant: { select: { lat: true, lng: true } }, assignment: { select: { id: true } } },
    });
    if (!order || order.status !== "READY" || order.assignment) return { status: "not-dispatchable" };
    const activeOffer = await prisma.riderOffer.findFirst({
        where: { orderId, status: "PENDING", expiresAt: { gt: new Date() } },
        select: { id: true },
    });
    if (activeOffer) return { status: "offer-pending", offerId: activeOffer.id };
    const candidates = await findNearbyEligibleRiders(order);
    for (const candidate of candidates) {
        const offer = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
            const currentOrder = await tx.order.findUnique({ where: { id: orderId }, select: { status: true, assignment: { select: { id: true } } } });
            if (currentOrder.status !== "READY" || currentOrder.assignment) return null;
            const prior = await tx.riderOffer.findUnique({ where: { orderId_riderId: { orderId, riderId: candidate.id } } });
            if (prior) return null;
            const currentRider = await tx.rider.findUnique({ where: { id: candidate.id } });
            if (!currentRider || currentRider.verificationStatus !== "APPROVED" || !currentRider.isOnline || !currentRider.isAvailable || currentRider.activeOrderCount >= currentRider.capacity) return null;
            return tx.riderOffer.create({
                data: { orderId, riderId: candidate.id, expiresAt: new Date(Date.now() + OFFER_TTL_SECONDS * 1000) },
                select: { id: true, riderId: true, expiresAt: true },
            });
        });
        if (!offer) continue;
        await dispatchQueue.add("expire-rider-offer", { orderId, offerId: offer.id }, {
            jobId: `offer-expire-${offer.id}`,
            delay: OFFER_TTL_SECONDS * 1000,
        });
        console.info(`Offered order ${orderId} to rider ${offer.riderId}; ${candidate.distanceKm.toFixed(2)} km away`);
        return { status: "offered", offerId: offer.id, riderId: offer.riderId };
    }
    throw Object.assign(new Error(`No eligible rider found within ${DISPATCH_RADIUS_KM} km for order ${orderId}`), { code: "NO_ELIGIBLE_RIDER" });
}

let recoverySweepRunning = false;
async function recoverUnassignedReadyOrders() {
    if (recoverySweepRunning) return;
    recoverySweepRunning = true;
    try {
        const orders = await prisma.order.findMany({
            where: { status: "READY", assignment: null },
            orderBy: { createdAt: "asc" },
            take: 100,
            select: { id: true },
        });
        const bucket = Math.floor(Date.now() / 30000);
        await Promise.all(orders.map((order) => dispatchQueue.add("dispatch-next-rider", { orderId: order.id }, {
            jobId: `dispatch-retry-${order.id}-${bucket}`,
        })));
    } catch (error) {
        console.error("Dispatch recovery sweep failed:", error.message);
    } finally { recoverySweepRunning = false; }
}

async function expireOffer(orderId, offerId) {
    const expired = await prisma.riderOffer.updateMany({
        where: { id: offerId, orderId, status: "PENDING", expiresAt: { lte: new Date() } },
        data: { status: "EXPIRED" },
    });
    if (!expired.count) return { status: "offer-already-resolved" };
    await dispatchQueue.add("dispatch-next-rider", { orderId }, { jobId: `dispatch-next-${orderId}-${offerId}` });
    return { status: "expired", offerId };
}

async function processJob(job) {
    if (job.name === "dispatch-ready-order" || job.name === "dispatch-next-rider") return createNextOffer(job.data.orderId);
    if (job.name === "expire-rider-offer") return expireOffer(job.data.orderId, job.data.offerId);
    throw new Error(`Unsupported dispatch job: ${job.name}`);
}

const worker = new Worker("tomato-dispatch", processJob, { connection: redisConnection(), concurrency: 10 });
const recoveryTimer = setInterval(recoverUnassignedReadyOrders, 30000);
recoveryTimer.unref();
recoverUnassignedReadyOrders();
worker.on("completed", (job, result) => console.info(`Dispatch job ${job.id} completed: ${result.status}`));
worker.on("failed", (job, error) => console.error(`Dispatch job ${job?.id || "unknown"} failed: ${error.message}`));
worker.on("error", (error) => console.error("Dispatch worker error:", error.message));

async function shutdown() {
    clearInterval(recoveryTimer);
    await worker.close();
    await dispatchQueue.close();
    if (redis.isOpen) await redis.quit();
    await prisma.$disconnect();
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

console.info("Tomato Live dispatch worker started");

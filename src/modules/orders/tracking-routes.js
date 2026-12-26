const { Router } = require("express");
const prisma = require("../../config/db");
const redis = require("../../config/redis");
const { authenticate } = require("../../middleware/authenticate");
const { subscribeOrderEvents } = require("../../services/tracking-events");

const router = Router();
const GEO_KEY = "riders:locations";
const HEARTBEAT_PREFIX = "rider:last-seen:";
const RIDER_OFFLINE_AFTER_SECONDS = Number(process.env.RIDER_OFFLINE_AFTER_SECONDS || 60);

async function getAuthorizedOrder(orderId, actor) {
    const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
            customer: { select: { userId: true } },
            restaurant: { select: { id: true, userId: true, name: true, lat: true, lng: true, address: true } },
            assignment: { include: { rider: { include: { user: { select: { id: true, name: true } } } } } },
        },
    });
    if (!order) return { error: { status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" } };
    const allowed = actor.role === "ADMIN"
        || (actor.role === "CUSTOMER" && order.customer.userId === actor.id)
        || (actor.role === "RESTAURANT" && order.restaurant.userId === actor.id)
        || (actor.role === "RIDER" && order.assignment?.rider.userId === actor.id);
    if (!allowed) return { error: { status: 403, code: "FORBIDDEN", message: "You cannot access tracking for this order" } };
    return { order };
}

async function getRiderCoordinates(riderId) {
    if (!riderId) return null;
    if (!redis.isOpen) await redis.connect();
    const result = await redis.sendCommand(["GEOPOS", GEO_KEY, riderId]);
    const coordinate = Array.isArray(result) ? result[0] : null;
    if (!Array.isArray(coordinate) || coordinate.length < 2 || coordinate[0] == null || coordinate[1] == null) return null;
    const heartbeat = Number(await redis.get(`${HEARTBEAT_PREFIX}${riderId}`));
    if (!Number.isFinite(heartbeat) || Date.now() - heartbeat > RIDER_OFFLINE_AFTER_SECONDS * 1000) return null;
    return { lng: Number(coordinate[0]), lat: Number(coordinate[1]) };
}

async function snapshotForOrder(order) {
    const rider = order.assignment?.rider;
    const riderLocation = rider ? await getRiderCoordinates(rider.id) : null;
    const dropoff = order.deliveryLat == null || order.deliveryLng == null ? null : {
        lat: order.deliveryLat,
        lng: order.deliveryLng,
        label: "Customer delivery address",
        address: order.deliveryAddress,
    };
    let distanceMeters = null;
    let etaMinutes = null;
    if (riderLocation && dropoff) {
        const radians = (degrees) => degrees * Math.PI / 180;
        const dLat = radians(dropoff.lat - riderLocation.lat);
        const dLng = radians(dropoff.lng - riderLocation.lng);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(riderLocation.lat)) * Math.cos(radians(dropoff.lat)) * Math.sin(dLng / 2) ** 2;
        distanceMeters = Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
        const configuredSpeed = Number(process.env.ESTIMATED_RIDER_SPEED_KMH || 20);
        const speedKmh = Number.isFinite(configuredSpeed) && configuredSpeed > 0 ? configuredSpeed : 20;
        etaMinutes = Math.ceil(distanceMeters / 1000 / speedKmh * 60);
    }
    return {
        order_id: order.id,
        status: order.status,
        updated_at: order.updatedAt,
        assignment: order.assignment ? {
            id: order.assignment.id,
            status: order.assignment.status,
            assigned_at: order.assignment.assignedAt,
            picked_up_at: order.assignment.pickedUpAt,
            delivered_at: order.assignment.deliveredAt,
            rider: { id: rider.id, name: rider.user.name },
        } : null,
        map: {
            pickup: order.restaurant.lat == null || order.restaurant.lng == null ? null : {
                lat: order.restaurant.lat,
                lng: order.restaurant.lng,
                label: order.restaurant.name,
                address: order.restaurant.address,
            },
            dropoff,
            rider: riderLocation ? { ...riderLocation, label: "Delivery rider", updated_at: rider.lastSeenAt } : null,
        },
        distance_meters: distanceMeters,
        eta_minutes: etaMinutes,
    };
}

router.get("/:id/tracking", authenticate, async (req, res, next) => {
    try {
        const result = await getAuthorizedOrder(req.params.id, req.actor);
        if (result.error) return next(result.error);
        return res.json(await snapshotForOrder(result.order));
    } catch (error) { return next(error); }
});

router.get("/:id/track", authenticate, async (req, res, next) => {
    let unsubscribe;
    let heartbeat;
    try {
        const result = await getAuthorizedOrder(req.params.id, req.actor);
        if (result.error) return next(result.error);
        res.status(200);
        res.set({
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
        const send = (eventName, data) => res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
        unsubscribe = await subscribeOrderEvents(req.params.id, (event) => {
            send(event.type || "tracking", event);
            if (event.type === "order.status" && event.status === "DELIVERED") {
                send("order.complete", event);
            }
        });
        const latest = await getAuthorizedOrder(req.params.id, req.actor);
        if (latest.error) {
            await unsubscribe();
            return res.end();
        }
        send("snapshot", await snapshotForOrder(latest.order));
        heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 20000);
        req.on("close", () => {
            clearInterval(heartbeat);
            unsubscribe?.().catch((error) => console.error("Tracking unsubscribe failed:", error.message));
        });
    } catch (error) {
        if (heartbeat) clearInterval(heartbeat);
        if (unsubscribe) await unsubscribe();
        if (!res.headersSent) return next(error);
        res.end();
    }
});

module.exports = router;

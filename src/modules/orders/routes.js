const { createHash } = require("node:crypto");
const { Router } = require("express");
const { Prisma } = require("@prisma/client");
const { z } = require("zod");
const prisma = require("../../config/db");
const dispatchQueue = require("../../config/dispatch-queue");
const { authenticate, requireRole } = require("../../middleware/authenticate");
const { publishOrderEvent } = require("../../services/tracking-events");
const { rateLimit } = require("../../middleware/rate-limit");

const router = Router();
const createOrderRateLimit = rateLimit({ name: "order-create", limit: 10, windowSeconds: 60 });

const createOrderSchema = z.object({
    restaurant_id: z.string().uuid(),
    items: z.array(z.object({
        menu_item_id: z.string().uuid(),
        quantity: z.number().int().min(1).max(99),
    }).strict()).min(1).max(100),
    delivery_address: z.string().trim().min(5).max(500),
    delivery_lat: z.number().min(-90).max(90),
    delivery_lng: z.number().min(-180).max(180),
}).strict().superRefine((value, context) => {
    const ids = value.items.map((item) => item.menu_item_id);
    if (new Set(ids).size !== ids.length) {
        context.addIssue({ code: "custom", path: ["items"], message: "Each menu item may appear only once; combine quantities" });
    }
});

const updateOrderStatusSchema = z.object({
    status: z.enum(["ACCEPTED", "READY", "REJECTED", "PICKED_UP", "DELIVERED"]),
    reason: z.string().trim().min(3).max(500).optional(),
}).strict().superRefine((value, context) => {
    if (value.status === "REJECTED" && !value.reason) {
        context.addIssue({ code: "custom", path: ["reason"], message: "A rejection reason is required" });
    }
});
const cancelOrderSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

function publicOrder(order) {
    return {
        id: order.id,
        status: order.status,
        subtotal: Number(order.subtotal),
        delivery_fee: Number(order.deliveryFee),
        total: Number(order.total),
        payment: order.payment ? {
            id: order.payment.id,
            status: order.payment.status,
            amount: Number(order.payment.amount),
            currency: order.payment.currency,
        } : undefined,
        items: order.items?.map((item) => ({
            id: item.id,
            menu_item_id: item.menuItemId,
            name: item.itemName,
            unit_price: Number(item.unitPrice),
            quantity: item.quantity,
            line_total: Number(item.lineTotal),
        })),
        created_at: order.createdAt,
    };
}

function distanceInKm(lat1, lng1, lat2, lng2) {
    const radians = (degrees) => degrees * Math.PI / 180;
    const dLat = radians(lat2 - lat1);
    const dLng = radians(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

router.post("/", authenticate, requireRole("CUSTOMER"), createOrderRateLimit, async (req, res, next) => {
    try {
        const input = createOrderSchema.parse(req.body);
        const idempotencyKey = req.get("Idempotency-Key")?.trim();
        if (!idempotencyKey || idempotencyKey.length > 200) {
            return next({
                status: 422,
                code: "IDEMPOTENCY_KEY_REQUIRED",
                message: "Provide an Idempotency-Key header between 1 and 200 characters",
            });
        }

        const customer = await prisma.customer.findUnique({ where: { userId: req.actor.id }, select: { id: true } });
        if (!customer) return next({ status: 403, code: "CUSTOMER_PROFILE_REQUIRED", message: "Customer profile not found" });

        const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const existing = await prisma.order.findUnique({
            where: { customerId_idempotencyKey: { customerId: customer.id, idempotencyKey } },
            include: { payment: true, items: true },
        });
        if (existing) {
            if (existing.requestHash !== requestHash) {
                return next({ status: 409, code: "IDEMPOTENCY_CONFLICT", message: "This Idempotency-Key was already used with a different request" });
            }
            return res.status(200).json({ order: publicOrder(existing) });
        }

        const restaurant = await prisma.restaurant.findFirst({
            where: {
                id: input.restaurant_id,
                isActive: true,
                verificationStatus: "APPROVED",
            },
            select: { id: true, lat: true, lng: true },
        });
        if (!restaurant) {
            return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Approved restaurant not found" });
        }
        if (restaurant.lat == null || restaurant.lng == null) {
            return next({ status: 409, code: "RESTAURANT_LOCATION_REQUIRED", message: "Restaurant pickup coordinates must be set before accepting orders" });
        }
        const radiusKm = Number(process.env.DELIVERY_RADIUS_KM || process.env.DISPATCH_RADIUS_KM || 5);
        const deliveryDistanceKm = distanceInKm(restaurant.lat, restaurant.lng, input.delivery_lat, input.delivery_lng);
        if (deliveryDistanceKm > radiusKm) {
            return next({
                status: 422,
                code: "DELIVERY_AREA_UNAVAILABLE",
                message: `Delivery is not available in this area. Choose a location within ${radiusKm} km of the restaurant.`,
                details: { distance_km: Number(deliveryDistanceKm.toFixed(2)), delivery_radius_km: radiusKm },
            });
        }

        const menuItems = await prisma.menuItem.findMany({
            where: {
                id: { in: input.items.map((item) => item.menu_item_id) },
                restaurantId: restaurant.id,
                isAvailable: true,
            },
        });
        if (menuItems.length !== input.items.length) {
            return next({ status: 422, code: "INVALID_MENU_ITEMS", message: "One or more menu items are unavailable or do not belong to this restaurant" });
        }

        const menuById = new Map(menuItems.map((item) => [item.id, item]));
        let subtotal = new Prisma.Decimal(0);
        const orderItems = input.items.map((requested) => {
            const menuItem = menuById.get(requested.menu_item_id);
            const unitPrice = new Prisma.Decimal(menuItem.price);
            const lineTotal = unitPrice.mul(requested.quantity);
            subtotal = subtotal.plus(lineTotal);
            return {
                menuItemId: menuItem.id,
                itemName: menuItem.name,
                unitPrice,
                quantity: requested.quantity,
                lineTotal,
            };
        });
        const deliveryFee = new Prisma.Decimal(0);
        const total = subtotal.plus(deliveryFee);

        const order = await prisma.$transaction(async (tx) => tx.order.create({
            data: {
                customerId: customer.id,
                restaurantId: restaurant.id,
                status: "PAYMENT_PENDING",
                subtotal,
                deliveryFee,
                total,
                deliveryAddress: input.delivery_address,
                deliveryLat: input.delivery_lat,
                deliveryLng: input.delivery_lng,
                idempotencyKey,
                requestHash,
                items: { create: orderItems },
                payment: { create: { amount: total, currency: "INR", status: "PENDING" } },
                statusHistory: { create: { fromStatus: null, toStatus: "PAYMENT_PENDING", actorUserId: req.actor.id } },
            },
            include: { payment: true, items: true },
        }));

        return res.status(201).json({ order: publicOrder(order) });
    } catch (error) {
        if (error.code === "P2002") {
            try {
                const customer = await prisma.customer.findUnique({ where: { userId: req.actor.id }, select: { id: true } });
                const existing = customer && await prisma.order.findUnique({
                    where: { customerId_idempotencyKey: { customerId: customer.id, idempotencyKey: req.get("Idempotency-Key").trim() } },
                    include: { payment: true, items: true },
                });
                if (existing) {
                    const input = createOrderSchema.parse(req.body);
                    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
                    if (existing.requestHash === hash) return res.status(200).json({ order: publicOrder(existing) });
                    return next({ status: 409, code: "IDEMPOTENCY_CONFLICT", message: "This Idempotency-Key was already used with a different request" });
                }
            } catch (lookupError) {
                return next(lookupError);
            }
        }
        return next(error);
    }
});

router.post("/:id/cancel", authenticate, requireRole("CUSTOMER"), async (req, res, next) => {
    try {
        const { reason } = cancelOrderSchema.parse(req.body);
        const order = await prisma.order.findUnique({
            where: { id: req.params.id },
            include: { customer: { select: { userId: true } }, payment: true },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        if (order.customer.userId !== req.actor.id) return next({ status: 403, code: "FORBIDDEN", message: "You cannot cancel this order" });
        if (order.status === "CANCELLED") return res.json({ order: { id: order.id, status: order.status }, duplicate: true });
        if (!["PAYMENT_PENDING", "PLACED"].includes(order.status)) {
            return next({ status: 409, code: "CANCELLATION_NOT_ALLOWED", message: "Orders can only be cancelled before restaurant acceptance" });
        }
        const result = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
            const current = await tx.order.findUnique({ where: { id: order.id }, include: { payment: true } });
            if (current.status === "CANCELLED") return { duplicate: true, refund: null };
            if (!["PAYMENT_PENDING", "PLACED"].includes(current.status)) {
                throw Object.assign(new Error("Order can no longer be cancelled"), { status: 409, code: "CANCELLATION_NOT_ALLOWED" });
            }
            const changed = await tx.order.updateMany({ where: { id: order.id, status: current.status }, data: { status: "CANCELLED" } });
            if (changed.count !== 1) throw Object.assign(new Error("Order status changed concurrently"), { status: 409, code: "ORDER_STATE_CONFLICT" });
            await tx.orderStatusHistory.create({
                data: { orderId: order.id, actorUserId: req.actor.id, fromStatus: current.status, toStatus: "CANCELLED", note: reason },
            });
            let refund = null;
            if (current.payment?.status === "SUCCEEDED") {
                await tx.payment.update({ where: { id: current.payment.id }, data: { status: "REFUND_PENDING" } });
                refund = await tx.refund.create({
                    data: { paymentId: current.payment.id, amount: current.payment.amount, reason },
                    select: { id: true, amount: true, status: true },
                });
                refund.amount = Number(refund.amount);
            } else if (current.payment?.status === "PENDING") {
                await tx.payment.update({ where: { id: current.payment.id }, data: { status: "FAILED" } });
            }
            return { duplicate: false, refund };
        });
        await publishOrderEvent(order.id, { type: "order.status", status: "CANCELLED", changed_at: new Date().toISOString() });
        return res.json({ order: { id: order.id, status: "CANCELLED" }, ...(result.refund ? { refund: result.refund } : {}), ...(result.duplicate ? { duplicate: true } : {}) });
    } catch (error) { return next(error); }
});

router.post("/:id/status", authenticate, requireRole("RESTAURANT", "RIDER"), async (req, res, next) => {
    try {
        const input = updateOrderStatusSchema.parse(req.body);
        const order = await prisma.order.findUnique({
            where: { id: req.params.id },
            include: {
                restaurant: { select: { userId: true } },
                payment: true,
                assignment: { include: { rider: { select: { userId: true } } } },
            },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        const isRestaurantOwner = req.actor.role === "RESTAURANT" && order.restaurant.userId === req.actor.id;
        const isAssignedRider = req.actor.role === "RIDER" && order.assignment?.rider.userId === req.actor.id;
        if (!isRestaurantOwner && !isAssignedRider) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot update orders for this restaurant" });
        }

        if (input.status === order.status) {
            if (input.status === "READY") {
                const job = await enqueueReadyOrder(order.id);
                return res.json({ order: { id: order.id, status: order.status, total: Number(order.total) }, dispatch: job });
            }
            return res.json({ order: { id: order.id, status: order.status, total: Number(order.total) }, duplicate: true });
        }

        const allowed = (isRestaurantOwner && order.status === "PLACED" && ["ACCEPTED", "REJECTED"].includes(input.status))
            || (isRestaurantOwner && order.status === "ACCEPTED" && input.status === "READY")
            || (isAssignedRider && order.status === "READY" && input.status === "PICKED_UP")
            || (isAssignedRider && order.status === "PICKED_UP" && input.status === "DELIVERED");
        if (!allowed) {
            return next({
                status: 409,
                code: "ILLEGAL_ORDER_TRANSITION",
                message: `Cannot change order from ${order.status} to ${input.status}`,
            });
        }
        if (input.status === "REJECTED" && order.payment?.status !== "SUCCEEDED") {
            return next({ status: 409, code: "PAYMENT_NOT_SUCCEEDED", message: "Only a paid order can be rejected by the restaurant" });
        }

        const result = await prisma.$transaction(async (tx) => {
            const changed = await tx.order.updateMany({
                where: { id: order.id, status: order.status },
                data: { status: input.status },
            });
            if (changed.count !== 1) {
                throw Object.assign(new Error("Order status changed concurrently"), { status: 409, code: "ORDER_STATE_CONFLICT" });
            }

            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    actorUserId: req.actor.id,
                    fromStatus: order.status,
                    toStatus: input.status,
                    note: input.status === "REJECTED" ? input.reason : null,
                },
            });

            let refund;
            if (input.status === "REJECTED") {
                await tx.payment.update({ where: { orderId: order.id }, data: { status: "REFUND_PENDING" } });
                refund = await tx.refund.create({
                    data: {
                        paymentId: order.payment.id,
                        amount: order.payment.amount,
                        reason: input.reason,
                    },
                    select: { id: true, amount: true, status: true, reason: true },
                });
            }

            if (input.status === "PICKED_UP" || input.status === "DELIVERED") {
                const assignmentStatus = input.status === "PICKED_UP" ? "ASSIGNED" : "PICKED_UP";
                const changedAssignment = await tx.deliveryAssignment.updateMany({
                    where: { orderId: order.id, riderId: order.assignment.riderId, status: assignmentStatus },
                    data: input.status === "PICKED_UP"
                        ? { status: "PICKED_UP", pickedUpAt: new Date() }
                        : { status: "DELIVERED", deliveredAt: new Date() },
                });
                if (changedAssignment.count !== 1) {
                    throw Object.assign(new Error("Delivery assignment changed concurrently"), { status: 409, code: "ASSIGNMENT_STATE_CONFLICT" });
                }
                if (input.status === "DELIVERED") {
                    await tx.$queryRaw`SELECT id FROM "Rider" WHERE id = ${order.assignment.riderId} FOR UPDATE`;
                    const rider = await tx.rider.findUnique({ where: { id: order.assignment.riderId } });
                    const activeOrderCount = Math.max(0, rider.activeOrderCount - 1);
                    await tx.rider.update({
                        where: { id: rider.id },
                        data: {
                            activeOrderCount,
                            isAvailable: rider.isOnline && rider.verificationStatus === "APPROVED" && activeOrderCount < rider.capacity,
                        },
                    });
                }
            }

            return {
                order: { id: order.id, status: input.status, total: Number(order.total) },
                ...(refund ? { refund: { ...refund, amount: Number(refund.amount) } } : {}),
            };
        });

        await publishOrderEvent(order.id, { type: "order.status", status: input.status, changed_at: new Date().toISOString() });
        if (input.status === "READY") {
            const dispatch = await enqueueReadyOrder(order.id);
            return res.json({ ...result, dispatch });
        }
        return res.json(result);
    } catch (error) {
        return next(error);
    }
});

async function enqueueReadyOrder(orderId) {
    const jobId = `dispatch-${orderId}`;
    try {
        await dispatchQueue.add("dispatch-ready-order", { orderId }, { jobId });
        return { jobId, status: "queued" };
    } catch (error) {
        throw Object.assign(new Error("Order is READY but dispatch job could not be queued; retry the READY update"), {
            status: 503,
            code: "DISPATCH_ENQUEUE_FAILED",
            cause: error,
        });
    }
}

router.get("/:id", authenticate, async (req, res, next) => {
    try {
        const order = await prisma.order.findUnique({
            where: { id: req.params.id },
            include: {
                customer: { select: { userId: true } },
                restaurant: { select: { userId: true, name: true } },
                assignment: { include: { rider: { select: { userId: true } } } },
                payment: true,
                items: true,
                statusHistory: { orderBy: { createdAt: "asc" } },
            },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        const authorized = req.actor.role === "ADMIN"
            || (req.actor.role === "CUSTOMER" && order.customer.userId === req.actor.id)
            || (req.actor.role === "RESTAURANT" && order.restaurant.userId === req.actor.id)
            || (req.actor.role === "RIDER" && order.assignment?.rider.userId === req.actor.id);
        if (!authorized) return next({ status: 403, code: "FORBIDDEN", message: "You cannot view this order" });
        return res.json({
            ...publicOrder(order),
            restaurant: { id: order.restaurantId, name: order.restaurant.name },
            delivery_address: order.deliveryAddress,
            delivery_coordinates: { lat: order.deliveryLat, lng: order.deliveryLng },
            assignment: order.assignment ? {
                id: order.assignment.id,
                status: order.assignment.status,
                rider_id: order.assignment.riderId,
            } : null,
            tracking_url: `/tracking?orderId=${encodeURIComponent(order.id)}`,
            status_history: order.statusHistory.map((event) => ({
                from_status: event.fromStatus,
                to_status: event.toStatus,
                note: event.note,
                created_at: event.createdAt,
            })),
        });
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

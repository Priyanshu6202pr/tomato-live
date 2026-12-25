const { createHash } = require("node:crypto");
const { Router } = require("express");
const { Prisma } = require("@prisma/client");
const { z } = require("zod");
const prisma = require("../../config/db");
const dispatchQueue = require("../../config/dispatch-queue");
const { authenticate, requireRole } = require("../../middleware/authenticate");

const router = Router();

const createOrderSchema = z.object({
    restaurant_id: z.string().uuid(),
    items: z.array(z.object({
        menu_item_id: z.string().uuid(),
        quantity: z.number().int().min(1).max(99),
    }).strict()).min(1).max(100),
    delivery_address: z.string().trim().min(5).max(500),
    delivery_lat: z.number().min(-90).max(90).optional(),
    delivery_lng: z.number().min(-180).max(180).optional(),
}).strict().superRefine((value, context) => {
    const ids = value.items.map((item) => item.menu_item_id);
    if (new Set(ids).size !== ids.length) {
        context.addIssue({ code: "custom", path: ["items"], message: "Each menu item may appear only once; combine quantities" });
    }
    if ((value.delivery_lat === undefined) !== (value.delivery_lng === undefined)) {
        context.addIssue({ code: "custom", path: ["delivery_lat"], message: "delivery_lat and delivery_lng must be provided together" });
    }
});

const updateOrderStatusSchema = z.object({
    status: z.enum(["ACCEPTED", "READY", "REJECTED"]),
    reason: z.string().trim().min(3).max(500).optional(),
}).strict().superRefine((value, context) => {
    if (value.status === "REJECTED" && !value.reason) {
        context.addIssue({ code: "custom", path: ["reason"], message: "A rejection reason is required" });
    }
});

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

router.post("/", authenticate, requireRole("CUSTOMER"), async (req, res, next) => {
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
            select: { id: true },
        });
        if (!restaurant) {
            return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Approved restaurant not found" });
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

router.post("/:id/status", authenticate, requireRole("RESTAURANT"), async (req, res, next) => {
    try {
        const input = updateOrderStatusSchema.parse(req.body);
        const order = await prisma.order.findUnique({
            where: { id: req.params.id },
            include: {
                restaurant: { select: { userId: true } },
                payment: true,
            },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        if (order.restaurant.userId !== req.actor.id) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot update orders for this restaurant" });
        }

        if (input.status === order.status) {
            if (input.status === "READY") {
                const job = await enqueueReadyOrder(order.id);
                return res.json({ order: { id: order.id, status: order.status, total: Number(order.total) }, dispatch: job });
            }
            return res.json({ order: { id: order.id, status: order.status, total: Number(order.total) }, duplicate: true });
        }

        const allowed = (order.status === "PLACED" && ["ACCEPTED", "REJECTED"].includes(input.status))
            || (order.status === "ACCEPTED" && input.status === "READY");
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

            return {
                order: { id: order.id, status: input.status, total: Number(order.total) },
                ...(refund ? { refund: { ...refund, amount: Number(refund.amount) } } : {}),
            };
        });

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

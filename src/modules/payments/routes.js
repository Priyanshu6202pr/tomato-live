const { createHash, createHmac, randomUUID, timingSafeEqual } = require("node:crypto");
const { Router } = require("express");
const { Prisma } = require("@prisma/client");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate, requireRole } = require("../../middleware/authenticate");
const { publishOrderEvent } = require("../../services/tracking-events");
const { rateLimit } = require("../../middleware/rate-limit");

const router = Router();
const mockPaymentRateLimit = rateLimit({ name: "mock-payment", limit: 10, windowSeconds: 60 });

const createPaymentSchema = z.object({ order_id: z.string().uuid() }).strict();
const webhookSchema = z.object({
    id: z.string().min(1).max(200),
    type: z.literal("payment.succeeded"),
    data: z.object({
        order_id: z.string().uuid(),
        amount: z.number().positive().finite(),
    }).strict(),
}).strict();

router.post("/create", authenticate, requireRole("CUSTOMER"), async (req, res, next) => {
    try {
        const input = createPaymentSchema.parse(req.body);
        const payment = await prisma.payment.findFirst({
            where: {
                orderId: input.order_id,
                order: { customer: { userId: req.actor.id } },
            },
            include: { order: { select: { id: true, status: true } } },
        });
        if (!payment) return next({ status: 404, code: "PAYMENT_NOT_FOUND", message: "Payment not found for this customer" });
        if (payment.status !== "PENDING" || payment.order.status !== "PAYMENT_PENDING") {
            return next({ status: 409, code: "PAYMENT_NOT_PENDING", message: "This order is not awaiting payment" });
        }
        return res.status(200).json({
            payment: {
                id: payment.id,
                order_id: payment.orderId,
                amount: Number(payment.amount),
                currency: payment.currency,
                status: payment.status,
            },
            message: "Mock payment created. Confirm it by sending a signed payment.succeeded webhook.",
        });
    } catch (error) {
        return next(error);
    }
});

router.post("/mock/confirm", authenticate, requireRole("CUSTOMER"), mockPaymentRateLimit, async (req, res, next) => {
    if (process.env.NODE_ENV === "production" || process.env.ENABLE_MOCK_PAYMENT_CONFIRM === "false") {
        return res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
    }
    try {
        const input = createPaymentSchema.parse(req.body);
        const payment = await prisma.payment.findFirst({
            where: { orderId: input.order_id, order: { customer: { userId: req.actor.id } } },
            include: { order: { select: { id: true, status: true } } },
        });
        if (!payment) return next({ status: 404, code: "PAYMENT_NOT_FOUND", message: "Payment not found for this customer" });
        if (payment.status === "SUCCEEDED" && payment.order.status === "PLACED") {
            return res.json({ payment: { id: payment.id, order_id: payment.orderId, status: "SUCCEEDED" }, order_status: "PLACED", duplicate: true });
        }
        const eventId = `mock-${randomUUID()}`;
        const payloadHash = createHash("sha256").update(`${eventId}:${payment.orderId}:${payment.amount}`).digest("hex");
        const confirmation = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${payment.orderId} FOR UPDATE`;
            const current = await tx.payment.findUnique({ where: { id: payment.id }, include: { order: true } });
            if (current.status === "SUCCEEDED" && current.order.status === "PLACED") return { duplicate: true };
            if (current.status !== "PENDING" || current.order.status !== "PAYMENT_PENDING") {
                throw Object.assign(new Error("Order is not awaiting mock payment confirmation"), { status: 409, code: "ORDER_NOT_PAYMENT_PENDING" });
            }
            await tx.payment.update({ where: { id: current.id }, data: { status: "SUCCEEDED" } });
            const changed = await tx.order.updateMany({ where: { id: current.orderId, status: "PAYMENT_PENDING" }, data: { status: "PLACED" } });
            if (changed.count !== 1) throw Object.assign(new Error("Order status changed while processing payment"), { status: 409, code: "ORDER_STATE_CONFLICT" });
            await tx.orderStatusHistory.create({ data: { orderId: current.orderId, fromStatus: "PAYMENT_PENDING", toStatus: "PLACED", note: "Mock payment succeeded" } });
            await tx.paymentWebhookEvent.create({ data: { providerEventId: eventId, eventType: "mock.payment.succeeded", payloadHash, processedAt: new Date() } });
            return { duplicate: false };
        });
        if (!confirmation.duplicate) await publishOrderEvent(payment.orderId, { type: "order.status", status: "PLACED", changed_at: new Date().toISOString() });
        return res.json({ payment: { id: payment.id, order_id: payment.orderId, status: "SUCCEEDED" }, order_status: "PLACED", duplicate: confirmation.duplicate });
    } catch (error) { return next(error); }
});

router.post("/webhook", async (req, res, next) => {
    try {
        if (!Buffer.isBuffer(req.rawBody)) {
            return next({ status: 400, code: "RAW_BODY_REQUIRED", message: "Payment webhook requires the raw request body" });
        }
        const secret = process.env.PAYMENT_WEBHOOK_SECRET;
        if (!secret) {
            return next({ status: 500, code: "WEBHOOK_NOT_CONFIGURED", message: "Payment webhook is not configured" });
        }

        const signatureHeader = req.get("X-Signature") || "";
        const timestampMatch = signatureHeader.match(/(?:^|,)\s*t=(\d+)(?:,|$)/);
        const signatureMatch = signatureHeader.match(/(?:^|,)\s*v1=([a-f\d]{64})(?:,|$)/i);
        if (!timestampMatch || !signatureMatch) {
            return next({ status: 401, code: "INVALID_SIGNATURE", message: "Payment signature is missing or malformed" });
        }

        const timestamp = Number(timestampMatch[1]);
        const toleranceSeconds = Number(process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS || 300);
        if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) {
            return next({ status: 401, code: "EXPIRED_SIGNATURE", message: "Payment signature timestamp is outside the allowed window" });
        }

        const expected = createHmac("sha256", secret)
            .update(`${timestampMatch[1]}.`)
            .update(req.rawBody)
            .digest();
        const provided = Buffer.from(signatureMatch[1], "hex");
        if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
            return next({ status: 401, code: "INVALID_SIGNATURE", message: "Payment signature is invalid" });
        }

        let parsedBody;
        try {
            parsedBody = JSON.parse(req.rawBody.toString("utf8"));
        } catch {
            return next({ status: 400, code: "INVALID_WEBHOOK_BODY", message: "Webhook body must be valid JSON" });
        }
        const event = webhookSchema.parse(parsedBody);
        const payloadHash = createHash("sha256").update(req.rawBody).digest("hex");

        const duplicate = await prisma.paymentWebhookEvent.findUnique({ where: { providerEventId: event.id } });
        if (duplicate) return res.json({ received: true, duplicate: true });

        await prisma.$transaction(async (tx) => {
            await tx.paymentWebhookEvent.create({
                data: { providerEventId: event.id, eventType: event.type, payloadHash },
            });

            const payment = await tx.payment.findUnique({
                where: { orderId: event.data.order_id },
                include: { order: true },
            });
            if (!payment) {
                throw Object.assign(new Error("Payment not found for webhook order"), { status: 404, code: "PAYMENT_NOT_FOUND" });
            }
            const eventAmount = new Prisma.Decimal(String(event.data.amount));
            if (!payment.amount.equals(eventAmount)) {
                throw Object.assign(new Error("Webhook amount does not match the order payment"), { status: 422, code: "PAYMENT_AMOUNT_MISMATCH" });
            }

            if (payment.status === "SUCCEEDED" && payment.order.status === "PLACED") {
                await tx.paymentWebhookEvent.update({
                    where: { providerEventId: event.id },
                    data: { processedAt: new Date() },
                });
                return;
            }
            if (payment.status !== "PENDING" || payment.order.status !== "PAYMENT_PENDING") {
                throw Object.assign(new Error("Order is not awaiting payment"), { status: 409, code: "ORDER_NOT_PAYMENT_PENDING" });
            }

            await tx.payment.update({ where: { id: payment.id }, data: { status: "SUCCEEDED" } });
            const changed = await tx.order.updateMany({
                where: { id: payment.orderId, status: "PAYMENT_PENDING" },
                data: { status: "PLACED" },
            });
            if (changed.count !== 1) {
                throw Object.assign(new Error("Order status changed while processing payment"), { status: 409, code: "ORDER_STATE_CONFLICT" });
            }
            await tx.orderStatusHistory.create({
                data: { orderId: payment.orderId, fromStatus: "PAYMENT_PENDING", toStatus: "PLACED", note: "Payment succeeded" },
            });
            await tx.paymentWebhookEvent.update({
                where: { providerEventId: event.id },
                data: { processedAt: new Date() },
            });
        });

        await publishOrderEvent(event.data.order_id, {
            type: "order.status",
            status: "PLACED",
            changed_at: new Date().toISOString(),
        });

        return res.json({ received: true, duplicate: false });
    } catch (error) {
        if (error.code === "P2002") return res.json({ received: true, duplicate: true });
        return next(error);
    }
});

module.exports = router;

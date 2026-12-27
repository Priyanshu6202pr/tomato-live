const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate, requireRole } = require("../../middleware/authenticate");
const { rateLimit } = require("../../middleware/rate-limit");
const { ask, askRestaurant } = require("./support.controller");

const router = Router();
const supportRateLimit = rateLimit({ name: "support-ask", limit: 20, windowSeconds: 60 });
const restaurantSupportRateLimit = rateLimit({ name: "restaurant-support-ask", limit: 20, windowSeconds: 60 });
const suggestionRateLimit = rateLimit({ name: "support-suggestion-notify", limit: 10, windowSeconds: 60 });
const notifySchema = z.object({
    order_id: z.string().uuid(),
    restaurant_id: z.string().uuid(),
}).strict();

router.post("/ask", authenticate, requireRole("CUSTOMER"), supportRateLimit, ask);
router.post("/restaurant-ask", authenticate, requireRole("RESTAURANT"), restaurantSupportRateLimit, askRestaurant);

router.post("/suggestions/notify", authenticate, requireRole("CUSTOMER"), suggestionRateLimit, async (req, res, next) => {
    try {
        const input = notifySchema.parse(req.body);
        const order = await prisma.order.findUnique({
            where: { id: input.order_id },
            select: { id: true, customer: { select: { userId: true } } },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        if (order.customer.userId !== req.actor.id) return next({ status: 403, code: "FORBIDDEN", message: "You cannot send a suggestion for this order" });

        const [suggestion, restaurant] = await Promise.all([
            prisma.restaurantSuggestion.findUnique({
                where: { orderId_restaurantId: { orderId: order.id, restaurantId: input.restaurant_id } },
                select: { id: true },
            }),
            prisma.restaurant.findFirst({
                where: { id: input.restaurant_id, isActive: true, verificationStatus: "APPROVED" },
                select: { id: true, name: true, userId: true },
            }),
        ]);
        if (!suggestion || !restaurant) return next({ status: 404, code: "SUGGESTION_NOT_FOUND", message: "Verified restaurant suggestion not found" });

        const notification = await prisma.notification.create({
            data: {
                recipientUserId: restaurant.userId,
                type: "RESTAURANT_SUGGESTION",
                title: "A customer is interested in your restaurant",
                body: `A customer selected ${restaurant.name} from Tomato Live support suggestions.`,
                data: { order_id: order.id, restaurant_id: restaurant.id },
            },
            select: { id: true, createdAt: true },
        });
        return res.status(201).json({ notification_id: notification.id, restaurant: restaurant.name, created_at: notification.createdAt });
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

const { z } = require("zod");
const prisma = require("../../config/db");
const { answerSupportQuestion } = require("./support.service");

const askSchema = z.object({
    order_id: z.string().uuid(),
    question: z.string().trim().min(1).max(2000),
}).strict();

async function askForRole(req, res, next, role) {
    try {
        const input = askSchema.parse(req.body);
        const order = await prisma.order.findUnique({
            where: { id: input.order_id },
            select: { id: true, customer: { select: { userId: true } }, restaurant: { select: { userId: true } } },
        });
        if (!order) return next({ status: 404, code: "ORDER_NOT_FOUND", message: "Order not found" });
        const ownerId = role === "CUSTOMER" ? order.customer.userId : order.restaurant.userId;
        if (ownerId !== req.actor.id) {
            return next({ status: 403, code: "FORBIDDEN", message: `You cannot ask support about this ${role.toLowerCase()} order` });
        }

        const result = await answerSupportQuestion({ question: input.question, orderId: order.id, userId: req.actor.id, actorRole: role });
        return res.json({ order_id: order.id, answer: result.answer, contacts: result.contacts, suggestions: result.suggestions });
    } catch (error) {
        return next(error);
    }
}

module.exports = {
    ask: (req, res, next) => askForRole(req, res, next, "CUSTOMER"),
    askRestaurant: (req, res, next) => askForRole(req, res, next, "RESTAURANT"),
};

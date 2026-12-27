const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate, requireRole } = require("../../middleware/authenticate");

const router = Router();

router.get("/", authenticate, requireRole("RESTAURANT"), async (req, res, next) => {
    try {
        const notifications = await prisma.notification.findMany({
            where: { recipientUserId: req.actor.id },
            orderBy: { createdAt: "desc" },
            take: 30,
        });
        return res.json({
            unread_count: notifications.filter((notification) => !notification.readAt).length,
            notifications: notifications.map((notification) => ({
                id: notification.id,
                type: notification.type,
                title: notification.title,
                body: notification.body,
                data: notification.data,
                read_at: notification.readAt,
                created_at: notification.createdAt,
            })),
        });
    } catch (error) { return next(error); }
});

router.patch("/:id/read", authenticate, requireRole("RESTAURANT"), async (req, res, next) => {
    try {
        const id = z.string().uuid().parse(req.params.id);
        const changed = await prisma.notification.updateMany({
            where: { id, recipientUserId: req.actor.id, readAt: null },
            data: { readAt: new Date() },
        });
        if (!changed.count) return next({ status: 404, code: "NOTIFICATION_NOT_FOUND", message: "Notification not found" });
        return res.json({ id, read: true });
    } catch (error) { return next(error); }
});

module.exports = router;

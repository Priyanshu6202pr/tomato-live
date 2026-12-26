const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate, requireRole } = require("../../middleware/authenticate");
const dispatchQueue = require("../../config/dispatch-queue");

const router = Router();
const adminOnly = [authenticate, requireRole("ADMIN")];
const rejectionSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

router.get("/verifications/pending", ...adminOnly, async (req, res, next) => {
    try {
        const [restaurants, riders] = await Promise.all([
            prisma.restaurant.findMany({
                where: { verificationStatus: "PENDING" },
                include: { user: { select: { id: true, name: true, email: true } } },
                orderBy: { createdAt: "asc" },
            }),
            prisma.rider.findMany({
                where: { verificationStatus: "PENDING" },
                include: { user: { select: { id: true, name: true, email: true } } },
                orderBy: { createdAt: "asc" },
            }),
        ]);
        return res.json({ restaurants, riders });
    } catch (error) {
        return next(error);
    }
});

router.get("/dispatch/metrics", ...adminOnly, async (req, res, next) => {
    try {
        const [queue, ordersByStatus, offersByStatus, riders, oldestReadyOrder, failedJobs] = await Promise.all([
            dispatchQueue.getJobCounts("waiting", "active", "delayed", "completed", "failed"),
            prisma.order.groupBy({ by: ["status"], _count: { _all: true } }),
            prisma.riderOffer.groupBy({ by: ["status"], _count: { _all: true } }),
            prisma.rider.aggregate({
                _count: { _all: true },
                where: { verificationStatus: "APPROVED", isOnline: true, isAvailable: true },
            }),
            prisma.order.findFirst({
                where: { status: "READY", assignment: null },
                orderBy: { createdAt: "asc" },
                select: { id: true, createdAt: true },
            }),
            dispatchQueue.getFailed(0, 9),
        ]);
        return res.json({
            queue,
            orders_by_status: Object.fromEntries(ordersByStatus.map((item) => [item.status, item._count._all])),
            offers_by_status: Object.fromEntries(offersByStatus.map((item) => [item.status, item._count._all])),
            online_available_riders: riders._count._all,
            oldest_ready_unassigned_order: oldestReadyOrder,
            recent_failed_jobs: failedJobs.map((job) => ({ id: job.id, name: job.name, failed_reason: job.failedReason, attempts_made: job.attemptsMade })),
            measured_at: new Date().toISOString(),
        });
    } catch (error) { return next(error); }
});

router.post("/restaurants/:id/verify", ...adminOnly, async (req, res, next) => {
    try {
        const restaurant = await prisma.restaurant.update({
            where: { id: req.params.id },
            data: {
                verificationStatus: "APPROVED",
                reviewedById: req.actor.id,
                reviewedAt: new Date(),
                rejectionReason: null,
                isActive: true,
            },
            select: { id: true, name: true, verificationStatus: true, isActive: true, reviewedAt: true },
        });
        return res.json({ restaurant });
    } catch (error) {
        return next(error);
    }
});

router.post("/restaurants/:id/reject", ...adminOnly, async (req, res, next) => {
    try {
        const { reason } = rejectionSchema.parse(req.body);
        const restaurant = await prisma.restaurant.update({
            where: { id: req.params.id },
            data: {
                verificationStatus: "REJECTED",
                reviewedById: req.actor.id,
                reviewedAt: new Date(),
                rejectionReason: reason,
                isActive: false,
            },
            select: { id: true, name: true, verificationStatus: true, isActive: true, rejectionReason: true },
        });
        return res.json({ restaurant });
    } catch (error) {
        return next(error);
    }
});

router.post("/riders/:id/verify", ...adminOnly, async (req, res, next) => {
    try {
        const rider = await prisma.rider.update({
            where: { id: req.params.id },
            data: {
                verificationStatus: "APPROVED",
                reviewedById: req.actor.id,
                reviewedAt: new Date(),
                rejectionReason: null,
            },
            select: { id: true, verificationStatus: true, capacity: true, reviewedAt: true },
        });
        return res.json({ rider });
    } catch (error) {
        return next(error);
    }
});

router.post("/riders/:id/reject", ...adminOnly, async (req, res, next) => {
    try {
        const { reason } = rejectionSchema.parse(req.body);
        const rider = await prisma.rider.update({
            where: { id: req.params.id },
            data: {
                verificationStatus: "REJECTED",
                reviewedById: req.actor.id,
                reviewedAt: new Date(),
                rejectionReason: reason,
                isOnline: false,
                isAvailable: false,
            },
            select: { id: true, verificationStatus: true, rejectionReason: true },
        });
        return res.json({ rider });
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate, requireRole } = require("../../middleware/authenticate");

const router = Router();
const deliveryRadiusKm = () => Number(process.env.DELIVERY_RADIUS_KM || process.env.DISPATCH_RADIUS_KM || 5);
const menuItemSchema = z.object({
    name: z.string().trim().min(2).max(150),
    description: z.string().trim().max(2000).optional(),
    imageUrl: z.string().url().max(2000).optional(),
    price: z.number().positive().max(99999999.99),
    isAvailable: z.boolean().optional(),
}).strict();
const restaurantProfileSchema = z.object({
    name: z.string().trim().min(2).max(150).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    address: z.string().trim().min(5).max(500).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    imageUrl: z.string().url().max(2000).nullable().optional(),
}).strict().superRefine((value, context) => {
    if (Object.keys(value).length === 0) context.addIssue({ code: "custom", message: "Provide at least one field to update" });
    if ((value.lat === undefined) !== (value.lng === undefined)) {
        context.addIssue({ code: "custom", path: ["lat"], message: "lat and lng must be updated together" });
    }
});

async function canManageRestaurant(restaurantId, actor) {
    const restaurant = await prisma.restaurant.findUnique({
        where: { id: restaurantId },
        select: { id: true, userId: true },
    });
    return restaurant && (actor.role === "ADMIN" || (actor.role === "RESTAURANT" && restaurant.userId === actor.id));
}

router.get("/restaurants", async (req, res, next) => {
    try {
        const restaurants = await prisma.restaurant.findMany({
            where: { isActive: true, verificationStatus: "APPROVED" },
            select: {
                id: true,
                name: true,
                description: true,
                address: true,
                lat: true,
                lng: true,
                imageUrl: true,
                menuItems: { where: { isAvailable: true }, select: { id: true }, take: 1 },
            },
            orderBy: { name: "asc" },
        });
        return res.json({ delivery_radius_km: deliveryRadiusKm(), restaurants: restaurants.map(({ menuItems, ...restaurant }) => ({
            ...restaurant,
            hasMenu: menuItems.length > 0,
        })) });
    } catch (error) {
        return next(error);
    }
});

router.get("/restaurants/:id", async (req, res, next) => {
    try {
        const restaurant = await prisma.restaurant.findFirst({
            where: { id: req.params.id, isActive: true, verificationStatus: "APPROVED" },
            select: { id: true, name: true, description: true, address: true, lat: true, lng: true, imageUrl: true },
        });
        if (!restaurant) return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Restaurant not found" });
        return res.json({ restaurant });
    } catch (error) { return next(error); }
});

router.patch("/restaurants/:id", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const input = restaurantProfileSchema.parse(req.body);
        const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.id }, select: { id: true, userId: true } });
        if (!restaurant) return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Restaurant not found" });
        if (req.actor.role !== "ADMIN" && restaurant.userId !== req.actor.id) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot update this restaurant" });
        }
        const updated = await prisma.restaurant.update({
            where: { id: restaurant.id },
            data: input,
            select: { id: true, name: true, description: true, address: true, lat: true, lng: true, imageUrl: true, verificationStatus: true, isActive: true },
        });
        return res.json({ restaurant: updated });
    } catch (error) { return next(error); }
});

router.get("/restaurants/:id/menu", async (req, res, next) => {
    try {
        const restaurant = await prisma.restaurant.findFirst({
            where: { id: req.params.id, isActive: true, verificationStatus: "APPROVED" },
            select: { id: true, name: true },
        });
        if (!restaurant) {
            return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Restaurant not found" });
        }
        const items = await prisma.menuItem.findMany({
            where: { restaurantId: restaurant.id, isAvailable: true },
            orderBy: { name: "asc" },
        });
        return res.json({ restaurant, items });
    } catch (error) {
        return next(error);
    }
});

router.get("/restaurants/:id/menu/manage", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.id }, select: { id: true, userId: true } });
        if (!restaurant) return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Restaurant not found" });
        if (req.actor.role !== "ADMIN" && restaurant.userId !== req.actor.id) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot manage this restaurant's menu" });
        }
        const items = await prisma.menuItem.findMany({ where: { restaurantId: restaurant.id }, orderBy: { name: "asc" } });
        return res.json({ items });
    } catch (error) { return next(error); }
});

router.get("/restaurants/:id/orders", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const statusParam = req.query.status;
        const viewParam = req.query.view;
        const allowedStatuses = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "REJECTED", "CANCELLED"];
        if (viewParam !== undefined && !["active", "history"].includes(viewParam)) {
            return next({ status: 422, code: "VALIDATION_ERROR", message: "view must be active or history" });
        }
        if (statusParam !== undefined && !allowedStatuses.includes(statusParam)) {
            return next({
                status: 422,
                code: "VALIDATION_ERROR",
                message: `status must be one of: ${allowedStatuses.join(", ")}`,
            });
        }

        const restaurant = await prisma.restaurant.findUnique({
            where: { id: req.params.id },
            select: { id: true, userId: true },
        });
        if (!restaurant) return next({ status: 404, code: "RESTAURANT_NOT_FOUND", message: "Restaurant not found" });
        if (req.actor.role !== "ADMIN" && restaurant.userId !== req.actor.id) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot view this restaurant's orders" });
        }

        const orders = await prisma.order.findMany({
            where: {
                restaurantId: restaurant.id,
                status: statusParam
                    ? statusParam
                    : viewParam === "history"
                        ? { in: ["DELIVERED", "REJECTED", "CANCELLED"] }
                        : { in: ["PLACED", "ACCEPTED", "READY", "PICKED_UP"] },
            },
            include: {
                customer: { include: { user: { select: { name: true } } } },
                payment: { select: { status: true, amount: true, currency: true } },
                items: true,
            },
            orderBy: { createdAt: viewParam === "history" ? "desc" : "asc" },
            take: 100,
        });

        return res.json({
            orders: orders.map((order) => ({
                id: order.id,
                status: order.status,
                total: Number(order.total),
                delivery_address: order.deliveryAddress,
                customer_name: order.customer.user.name,
                payment: order.payment ? {
                    status: order.payment.status,
                    amount: Number(order.payment.amount),
                    currency: order.payment.currency,
                } : null,
                items: order.items.map((item) => ({
                    id: item.id,
                    menu_item_id: item.menuItemId,
                    name: item.itemName,
                    unit_price: Number(item.unitPrice),
                    quantity: item.quantity,
                    line_total: Number(item.lineTotal),
                })),
                created_at: order.createdAt,
            })),
        });
    } catch (error) {
        return next(error);
    }
});

router.post("/restaurants/:id/menu", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const input = menuItemSchema.parse(req.body);
        if (!await canManageRestaurant(req.params.id, req.actor)) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot manage this restaurant's menu" });
        }
        const item = await prisma.menuItem.create({
            data: { ...input, restaurantId: req.params.id },
        });
        return res.status(201).json({ item });
    } catch (error) {
        return next(error);
    }
});

router.patch("/menu-items/:id", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const input = menuItemSchema.partial().parse(req.body);
        if (Object.keys(input).length === 0) {
            return next({ status: 422, code: "VALIDATION_ERROR", message: "Provide at least one menu field to update" });
        }
        const item = await prisma.menuItem.findUnique({
            where: { id: req.params.id },
            select: { id: true, restaurantId: true },
        });
        if (!item) return next({ status: 404, code: "MENU_ITEM_NOT_FOUND", message: "Menu item not found" });
        if (!await canManageRestaurant(item.restaurantId, req.actor)) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot manage this menu item" });
        }
        const updated = await prisma.menuItem.update({ where: { id: item.id }, data: input });
        return res.json({ item: updated });
    } catch (error) {
        return next(error);
    }
});

router.delete("/menu-items/:id", authenticate, requireRole("RESTAURANT", "ADMIN"), async (req, res, next) => {
    try {
        const item = await prisma.menuItem.findUnique({
            where: { id: req.params.id },
            select: { id: true, restaurantId: true },
        });
        if (!item) return next({ status: 404, code: "MENU_ITEM_NOT_FOUND", message: "Menu item not found" });
        if (!await canManageRestaurant(item.restaurantId, req.actor)) {
            return next({ status: 403, code: "FORBIDDEN", message: "You cannot manage this menu item" });
        }
        await prisma.menuItem.delete({ where: { id: item.id } });
        return res.status(204).send();
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

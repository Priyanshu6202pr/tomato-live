const { Router } = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const prisma = require("../../config/db");
const { authenticate } = require("../../middleware/authenticate");
const { signToken } = require("../../utils/jwt");
const { rateLimit } = require("../../middleware/rate-limit");

const router = Router();
const loginRateLimit = rateLimit({ name: "login", limit: 10, windowSeconds: 60 });

const registerSchema = z.object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
    password: z.string().min(8).max(128),
}).strict();

const loginSchema = z.object({
    email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
    password: z.string().min(1).max(128),
}).strict();

const registerRestaurantSchema = registerSchema.extend({
    phone: z.string().trim().max(30).optional(),
    restaurant: z.object({
        name: z.string().trim().min(2).max(150),
        description: z.string().trim().max(2000).optional(),
        address: z.string().trim().min(5).max(500),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
    }).strict(),
}).strict();

const registerRiderSchema = registerSchema.extend({
    phone: z.string().trim().min(6).max(30),
}).strict();

function publicUser(user) {
    return { id: user.id, name: user.name, email: user.email, role: user.role };
}

router.post("/register", async (req, res, next) => {
    try {
        const input = registerSchema.parse(req.body);
        const passwordHash = await bcrypt.hash(input.password, 12);
        const user = await prisma.user.create({
            data: {
                name: input.name,
                email: input.email,
                passwordHash,
                role: "CUSTOMER",
                customer: { create: {} },
            },
        });
        return res.status(201).json({ token: signToken(user), user: publicUser(user) });
    } catch (error) {
        return next(error);
    }
});

router.post("/register/restaurant", async (req, res, next) => {
    try {
        const input = registerRestaurantSchema.parse(req.body);
        const passwordHash = await bcrypt.hash(input.password, 12);
        const user = await prisma.user.create({
            data: {
                name: input.name,
                email: input.email,
                passwordHash,
                role: "RESTAURANT",
                restaurant: {
                    create: {
                        ...input.restaurant,
                        phone: input.phone,
                        verificationStatus: "PENDING",
                        isActive: false,
                    },
                },
            },
            include: { restaurant: { select: { id: true, verificationStatus: true } } },
        });
        return res.status(201).json({
            token: signToken(user),
            user: publicUser(user),
            restaurant: user.restaurant,
        });
    } catch (error) {
        return next(error);
    }
});

router.post("/register/rider", async (req, res, next) => {
    try {
        const input = registerRiderSchema.parse(req.body);
        const passwordHash = await bcrypt.hash(input.password, 12);
        const user = await prisma.user.create({
            data: {
                name: input.name,
                email: input.email,
                passwordHash,
                role: "RIDER",
                rider: {
                    create: {
                        phone: input.phone,
                        verificationStatus: "PENDING",
                    },
                },
            },
            include: { rider: { select: { id: true, verificationStatus: true } } },
        });
        return res.status(201).json({
            token: signToken(user),
            user: publicUser(user),
            rider: user.rider,
        });
    } catch (error) {
        return next(error);
    }
});

router.post("/login", loginRateLimit, async (req, res, next) => {
    try {
        const input = loginSchema.parse(req.body);
        const user = await prisma.user.findUnique({ where: { email: input.email } });
        const valid = user && await bcrypt.compare(input.password, user.passwordHash);
        if (!valid) {
            return next({ status: 401, code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" });
        }
        return res.status(200).json({ token: signToken(user), user: publicUser(user) });
    } catch (error) {
        return next(error);
    }
});

router.get("/me", authenticate, async (req, res, next) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.actor.id },
            select: {
                id: true,
                name: true,
                email: true,
                role: true,
                customer: { select: { id: true } },
                restaurant: { select: { id: true, verificationStatus: true, isActive: true } },
                rider: { select: { id: true, verificationStatus: true, isOnline: true, isAvailable: true, capacity: true } },
            },
        });
        if (!user) {
            return next({ status: 401, code: "INVALID_TOKEN", message: "Authenticated user no longer exists" });
        }
        const profile = user.customer || user.restaurant || user.rider || null;
        const { customer, restaurant, rider, ...safeUser } = user;
        return res.status(200).json({ user: safeUser, profile });
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

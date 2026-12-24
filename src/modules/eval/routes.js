const { randomBytes, randomUUID } = require("node:crypto");
const { Router } = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const prisma = require("../../config/db");
const { signToken } = require("../../utils/jwt");

const router = Router();

const actorsSchema = z.object({
    riders: z.number().int().min(0).max(1000),
    restaurants: z.number().int().min(0).max(1000),
    customers: z.number().int().min(0).max(1000),
    near: z.object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
    }).strict(),
    rider_capacity: z.number().int().min(1).max(100).default(2),
}).strict();

function actorEmail(prefix) {
    return `${prefix}-${randomUUID()}@eval.tomatolive.test`;
}

router.post("/actors", async (req, res, next) => {
    if (process.env.ENABLE_EVAL_ENDPOINTS !== "true") {
        return res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
    }

    try {
        const input = actorsSchema.parse(req.body);
        const total = input.riders + input.restaurants + input.customers;
        if (total > 2000) {
            return next({
                status: 422,
                code: "VALIDATION_ERROR",
                message: "The combined actor count cannot exceed 2000",
            });
        }

        // Eval actors do not receive a password. Hash one random, unreturned credential
        // for their records so no plaintext credential is persisted.
        const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 12);
        const created = await prisma.$transaction(async (tx) => {
            const output = { riders: [], restaurants: [], customers: [] };

            for (let i = 0; i < input.riders; i += 1) {
                const user = await tx.user.create({
                    data: {
                        name: `Eval Rider ${i + 1}`,
                        email: actorEmail("rider"),
                        passwordHash,
                        role: "RIDER",
                        rider: {
                            create: {
                                capacity: input.rider_capacity,
                                verificationStatus: "APPROVED",
                                isOnline: true,
                                isAvailable: true,
                            },
                        },
                    },
                    include: { rider: true },
                });
                output.riders.push({ id: user.rider.id, token: signToken(user), capacity: input.rider_capacity });
            }

            for (let i = 0; i < input.restaurants; i += 1) {
                const user = await tx.user.create({
                    data: {
                        name: `Eval Restaurant ${i + 1}`,
                        email: actorEmail("restaurant"),
                        passwordHash,
                        role: "RESTAURANT",
                        restaurant: {
                            create: {
                                name: `Eval Restaurant ${i + 1}`,
                                address: `Near ${input.near.lat}, ${input.near.lng}`,
                                lat: input.near.lat,
                                lng: input.near.lng,
                                verificationStatus: "APPROVED",
                                isActive: true,
                            },
                        },
                    },
                    include: { restaurant: true },
                });
                output.restaurants.push({ id: user.restaurant.id, token: signToken(user) });
            }

            for (let i = 0; i < input.customers; i += 1) {
                const user = await tx.user.create({
                    data: {
                        name: `Eval Customer ${i + 1}`,
                        email: actorEmail("customer"),
                        passwordHash,
                        role: "CUSTOMER",
                        customer: { create: {} },
                    },
                    include: { customer: true },
                });
                output.customers.push({ id: user.customer.id, token: signToken(user) });
            }

            return output;
        }, { timeout: 30000 });

        return res.status(201).json(created);
    } catch (error) {
        return next(error);
    }
});

module.exports = router;

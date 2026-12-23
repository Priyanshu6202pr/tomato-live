require("dotenv").config();

const bcrypt = require("bcryptjs");
const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient();

async function main() {
    const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD;
    if (!email || !password) {
        throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD to create the initial admin");
    }
    if (password.length < 12) {
        throw new Error("ADMIN_PASSWORD must be at least 12 characters");
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await prisma.user.upsert({
        where: { email },
        update: { name: process.env.ADMIN_NAME || "Tomato Live Admin", passwordHash, role: "ADMIN" },
        create: {
            name: process.env.ADMIN_NAME || "Tomato Live Admin",
            email,
            passwordHash,
            role: "ADMIN",
        },
    });
    console.log(`Admin account ready: ${email}`);
}

main()
    .catch((error) => {
        console.error("Seed failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => prisma.$disconnect());

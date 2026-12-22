require("dotenv").config();

const app = require("./src/app");
const prisma = require("./src/config/db");
const redis = require("./src/config/redis");

const PORT = process.env.PORT || 5000;

async function startServer() {
    try {
        await prisma.$connect();
        console.log("PostgreSQL connected");

        await redis.connect();
        console.log("Redis connected");

        app.listen(PORT, "0.0.0.0", () => {
            console.log(`Server running on port ${PORT}`);
        });
    } catch (error) {
        console.error("Server startup failed:", error);
        process.exit(1);
    }
}

startServer();
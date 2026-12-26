const { Queue } = require("bullmq");

function redisConnection() {
    const redisUrl = new URL(process.env.REDIS_URL);
    const database = redisUrl.pathname.length > 1 ? Number(redisUrl.pathname.slice(1)) : 0;
    return {
        host: redisUrl.hostname,
        port: Number(redisUrl.port || (redisUrl.protocol === "rediss:" ? 6380 : 6379)),
        ...(redisUrl.username ? { username: decodeURIComponent(redisUrl.username) } : {}),
        ...(redisUrl.password ? { password: decodeURIComponent(redisUrl.password) } : {}),
        db: Number.isInteger(database) ? database : 0,
        maxRetriesPerRequest: null,
        ...(redisUrl.protocol === "rediss:" ? { tls: {} } : {}),
    };
}

const dispatchQueue = new Queue("tomato-dispatch", {
    connection: redisConnection(),
    defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
    },
});

dispatchQueue.on("error", (error) => {
    console.error("Dispatch queue error:", error.message);
});

module.exports = dispatchQueue;
module.exports.redisConnection = redisConnection;

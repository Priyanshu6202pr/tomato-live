const { createHash } = require("node:crypto");
const redis = require("../config/redis");

const incrementWindowScript = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('TTL', KEYS[1])}
`;

function rateLimit({ name, limit, windowSeconds, identity = (req) => req.actor?.id || req.ip }) {
    return async (req, res, next) => {
        try {
            if (!redis.isOpen) await redis.connect();
            const source = String(identity(req) || "unknown");
            const digest = createHash("sha256").update(source).digest("hex").slice(0, 32);
            const [count, ttl] = await redis.eval(incrementWindowScript, {
                keys: [`rate-limit:${name}:${digest}`],
                arguments: [String(windowSeconds)],
            });
            const used = Number(count);
            const remaining = Math.max(0, limit - used);
            const retryAfter = Math.max(1, Number(ttl));
            res.set("RateLimit-Limit", String(limit));
            res.set("RateLimit-Remaining", String(remaining));
            res.set("RateLimit-Reset", String(retryAfter));
            if (used > limit) {
                res.set("Retry-After", String(retryAfter));
                return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests; try again shortly" } });
            }
            return next();
        } catch (error) { return next(error); }
    };
}

module.exports = { rateLimit };

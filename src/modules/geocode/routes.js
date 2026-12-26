const { createHash } = require("node:crypto");
const { Router } = require("express");
const { z } = require("zod");
const redis = require("../../config/redis");

const router = Router();
const querySchema = z.string().trim().min(3).max(160);
const nextRequestScript = `
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
local now = tonumber(ARGV[1])
if nextAt > now then return nextAt - now end
redis.call('SET', KEYS[1], now + 1100, 'PX', 5000)
return 0
`;

router.get("/search", async (req, res, next) => {
    try {
        const query = querySchema.parse(req.query.q);
        if (!redis.isOpen) await redis.connect();
        const digest = createHash("sha256").update(query.toLowerCase()).digest("hex");
        const cacheKey = `geocode:search:${digest}`;
        const cached = await redis.get(cacheKey);
        if (cached) return res.json({ results: JSON.parse(cached), cached: true });

        const waitMs = Number(await redis.eval(nextRequestScript, {
            keys: ["geocode:nominatim:next-request"],
            arguments: [String(Date.now())],
        }));
        if (waitMs > 0) {
            res.set("Retry-After", String(Math.ceil(waitMs / 1000)));
            return next({ status: 429, code: "GEOCODER_RATE_LIMITED", message: "Please wait briefly before searching another address" });
        }

        const url = new URL(process.env.GEOCODER_SEARCH_URL || "https://nominatim.openstreetmap.org/search");
        url.searchParams.set("format", "jsonv2");
        url.searchParams.set("limit", "5");
        url.searchParams.set("q", query);
        const response = await fetch(url, {
            headers: {
                Accept: "application/json",
                "User-Agent": process.env.GEOCODER_USER_AGENT || "TomatoLive/1.0 (local development)",
            },
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return next({ status: 502, code: "GEOCODER_UNAVAILABLE", message: "Address search is temporarily unavailable" });
        const places = await response.json();
        const results = places.map((place) => ({
            label: place.display_name,
            lat: Number(place.lat),
            lng: Number(place.lon),
        })).filter((place) => Number.isFinite(place.lat) && Number.isFinite(place.lng));
        await redis.set(cacheKey, JSON.stringify(results), { EX: 86400 });
        return res.json({ results, cached: false });
    } catch (error) { return next(error); }
});

module.exports = router;

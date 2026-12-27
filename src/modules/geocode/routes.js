const { createHash } = require("node:crypto");
const { Router } = require("express");
const { z } = require("zod");
const redis = require("../../config/redis");

const router = Router();
const querySchema = z.string().trim().min(3).max(160);
const coordinateSchema = z.object({
    lat: z.coerce.number().finite().min(-90).max(90),
    lng: z.coerce.number().finite().min(-180).max(180),
});
const nextRequestScript = `
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
local now = tonumber(ARGV[1])
if nextAt > now then return nextAt - now end
redis.call('SET', KEYS[1], now + 1100, 'PX', 5000)
return 0
`;

async function reserveGeocoderRequest(res, next) {
    if (!redis.isOpen) await redis.connect();
    const waitMs = Number(await redis.eval(nextRequestScript, {
        keys: ["geocode:nominatim:next-request"],
        arguments: [String(Date.now())],
    }));
    if (waitMs <= 0) return true;
    res.set("Retry-After", String(Math.ceil(waitMs / 1000)));
    next({ status: 429, code: "GEOCODER_RATE_LIMITED", message: "Please wait briefly before searching another address" });
    return false;
}

function publicPlace(place, fallback = "") {
    const address = place.address || {};
    const locality = address.neighbourhood || address.suburb || address.village || address.town || address.city || address.city_district || address.hamlet || "";
    const district = address.state_district || address.district || address.county || "";
    const region = address.state || address.region || "";
    const name = place.name && place.name !== locality ? place.name : "";
    const parts = [...new Set([name, locality, district, region].filter(Boolean))];
    return {
        label: parts.join(", ") || place.display_name || fallback,
        full_address: place.display_name || parts.join(", ") || fallback,
        locality,
        district,
        region,
        lat: Number(place.lat),
        lng: Number(place.lon),
    };
}

router.get("/search", async (req, res, next) => {
    try {
        const query = querySchema.parse(req.query.q);
        if (!redis.isOpen) await redis.connect();
        const digest = createHash("sha256").update(query.toLowerCase()).digest("hex");
        const cacheKey = `geocode:search:${digest}`;
        const cached = await redis.get(cacheKey);
        if (cached) return res.json({ results: JSON.parse(cached), cached: true });

        if (!await reserveGeocoderRequest(res, next)) return;

        const url = new URL(process.env.GEOCODER_SEARCH_URL || "https://nominatim.openstreetmap.org/search");
        url.searchParams.set("format", "jsonv2");
        url.searchParams.set("limit", "5");
        url.searchParams.set("addressdetails", "1");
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
        const results = places.map((place) => publicPlace(place)).filter((place) => Number.isFinite(place.lat) && Number.isFinite(place.lng));
        await redis.set(cacheKey, JSON.stringify(results), { EX: 86400 });
        return res.json({ results, cached: false });
    } catch (error) { return next(error); }
});

router.get("/reverse", async (req, res, next) => {
    try {
        const { lat, lng } = coordinateSchema.parse(req.query);
        const roundedLat = Number(lat.toFixed(5));
        const roundedLng = Number(lng.toFixed(5));
        if (!redis.isOpen) await redis.connect();
        const cacheKey = `geocode:reverse:${roundedLat}:${roundedLng}`;
        const cached = await redis.get(cacheKey);
        if (cached) return res.json({ place: JSON.parse(cached), cached: true });
        if (!await reserveGeocoderRequest(res, next)) return;

        const baseUrl = process.env.GEOCODER_REVERSE_URL
            || new URL("/reverse", process.env.GEOCODER_SEARCH_URL || "https://nominatim.openstreetmap.org/search").toString();
        const url = new URL(baseUrl);
        url.searchParams.set("format", "jsonv2");
        url.searchParams.set("lat", String(roundedLat));
        url.searchParams.set("lon", String(roundedLng));
        url.searchParams.set("zoom", "18");
        url.searchParams.set("addressdetails", "1");
        const response = await fetch(url, {
            headers: {
                Accept: "application/json",
                "User-Agent": process.env.GEOCODER_USER_AGENT || "TomatoLive/1.0 (local development)",
            },
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return next({ status: 502, code: "GEOCODER_UNAVAILABLE", message: "Location details are temporarily unavailable" });
        const rawPlace = await response.json();
        const place = publicPlace(rawPlace, `Map pin ${roundedLat}, ${roundedLng}`);
        place.lat = roundedLat;
        place.lng = roundedLng;
        await redis.set(cacheKey, JSON.stringify(place), { EX: 86400 });
        return res.json({ place, cached: false });
    } catch (error) { return next(error); }
});

module.exports = router;

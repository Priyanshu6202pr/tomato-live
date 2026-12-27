const redis = require("../config/redis");

const GEO_KEY = "riders:locations";
const HEARTBEAT_PREFIX = "rider:last-seen:";

async function getFreshRiderLocation(riderId) {
    if (!riderId) return null;
    if (!redis.isOpen) await redis.connect();

    const result = await redis.sendCommand(["GEOPOS", GEO_KEY, riderId]);
    const coordinate = Array.isArray(result) ? result[0] : null;
    if (!Array.isArray(coordinate) || coordinate.length < 2 || coordinate[0] == null || coordinate[1] == null) return null;

    const heartbeat = Number(await redis.get(`${HEARTBEAT_PREFIX}${riderId}`));
    const configuredOfflineAfter = Number(process.env.RIDER_OFFLINE_AFTER_SECONDS || 60);
    const offlineAfterSeconds = Number.isFinite(configuredOfflineAfter) && configuredOfflineAfter > 0 ? configuredOfflineAfter : 60;
    const offlineAfterMs = offlineAfterSeconds * 1000;
    if (!Number.isFinite(heartbeat) || Date.now() - heartbeat > offlineAfterMs) return null;

    return {
        lng: Number(coordinate[0]),
        lat: Number(coordinate[1]),
        updatedAt: new Date(heartbeat),
    };
}

module.exports = { getFreshRiderLocation };

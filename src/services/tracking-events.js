const redis = require("../config/redis");

function channelForOrder(orderId) {
    return `order:tracking:${orderId}`;
}

async function publishOrderEvent(orderId, event) {
    try {
        if (!redis.isOpen) await redis.connect();
        await redis.publish(channelForOrder(orderId), JSON.stringify({ ...event, order_id: orderId, emitted_at: new Date().toISOString() }));
        return true;
    } catch (error) {
        console.error("Order tracking publish failed:", error.message);
        return false;
    }
}

async function subscribeOrderEvents(orderId, onEvent) {
    const subscriber = redis.duplicate();
    subscriber.on("error", (error) => console.error("Tracking subscriber error:", error.message));
    await subscriber.connect();
    await subscriber.subscribe(channelForOrder(orderId), (message) => {
        try { onEvent(JSON.parse(message)); }
        catch (error) { console.error("Invalid tracking event:", error.message); }
    });
    return async () => {
        if (subscriber.isOpen) await subscriber.quit();
    };
}

module.exports = { publishOrderEvent, subscribeOrderEvents };

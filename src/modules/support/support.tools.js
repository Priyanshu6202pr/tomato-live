const { z } = require("zod");
const prisma = require("../../config/db");
const { getFreshRiderLocation } = require("../../services/rider-location");

const orderIdSchema = z.object({ order_id: z.string().uuid() }).strict();
const searchSchema = z.object({ query: z.string().trim().min(1).max(100) }).strict();

const toolDefinitions = [
    {
        type: "function",
        name: "get_order_details",
        description: "Get current state, payment state, items, total, and timestamps for the customer's authorized order.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "get_restaurant_status",
        description: "Get the restaurant's recorded decision and preparation timeline for the customer's order.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "get_delivery_status",
        description: "Get dispatch and rider assignment status for the customer's order.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "get_rider_location",
        description: "Get the latest fresh rider GPS location only after a rider has accepted the customer's delivery.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "classify_order_delay",
        description: "Measure order lifecycle stages against configured thresholds. Return unknown when thresholds or timestamps are unavailable; never guess a cause.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "get_order_contact",
        description: "Get a saved phone number for the customer's restaurant or assigned delivery rider. Never guess a phone number.",
        strict: true,
        parameters: {
            type: "object",
            properties: {
                order_id: { type: "string" },
                party: { type: "string", enum: ["rider", "restaurant"] },
            },
            required: ["order_id", "party"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "search_restaurants",
        description: "Find admin-approved restaurants and menu items near the authorized order's delivery address. Returns suggestions only.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" }, query: { type: "string" } },
            required: ["order_id", "query"],
            additionalProperties: false,
        },
    },
    {
        type: "function",
        name: "get_restaurant_order_instruction",
        description: "For a restaurant owner, return the next valid step for one of their own orders.",
        strict: true,
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
            additionalProperties: false,
        },
    },
];

function distanceKm(a, b) {
    const radians = (degrees) => degrees * Math.PI / 180;
    const dLat = radians(b.lat - a.lat);
    const dLng = radians(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function authorizedOrder(orderId, context, include) {
    if (orderId !== context.orderId) return null;
    const projection = include.select ? { select: include.select } : { include };
    const ownership = context.actorRole === "RESTAURANT"
        ? { restaurant: { userId: context.userId } }
        : { customer: { userId: context.userId } };
    return prisma.order.findFirst({
        where: { id: orderId, ...ownership },
        ...projection,
    });
}

async function orderDetails(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        payment: { select: { status: true, updatedAt: true } },
        items: { select: { itemName: true, quantity: true, lineTotal: true } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    return {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment?.status || "UNKNOWN",
        payment_updated_at: order.payment?.updatedAt || null,
        total: Number(order.total),
        created_at: order.createdAt,
        updated_at: order.updatedAt,
        items: order.items.map((item) => ({ name: item.itemName, quantity: item.quantity, line_total: Number(item.lineTotal) })),
    };
}

async function restaurantStatus(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        restaurant: { select: { name: true } },
        statusHistory: { orderBy: { createdAt: "asc" }, select: { fromStatus: true, toStatus: true, note: true, createdAt: true } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    return {
        order_id: order.id,
        restaurant: order.restaurant.name,
        current_order_status: order.status,
        restaurant_events: order.statusHistory
            .filter((event) => ["PLACED", "ACCEPTED", "READY", "REJECTED"].includes(event.toStatus))
            .map((event) => ({ status: event.toStatus, at: event.createdAt, note: event.note })),
    };
}

async function deliveryStatus(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        assignment: { include: { rider: { include: { user: { select: { name: true } } } } } },
        riderOffers: { select: { status: true, createdAt: true, updatedAt: true, expiresAt: true } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    return {
        order_id: order.id,
        order_status: order.status,
        assignment: order.assignment ? {
            assigned: true,
            rider_name: order.assignment.rider.user.name,
            status: order.assignment.status,
            assigned_at: order.assignment.assignedAt,
            picked_up_at: order.assignment.pickedUpAt,
            delivered_at: order.assignment.deliveredAt,
        } : { assigned: false },
        dispatch_offers: order.riderOffers.map((offer) => ({ status: offer.status, created_at: offer.createdAt, expires_at: offer.expiresAt })),
    };
}

async function riderLocation(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        assignment: { select: { riderId: true, rider: { select: { user: { select: { name: true } } } } } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    if (!order.assignment) return { available: false, reason: "No rider has accepted this delivery yet." };
    const location = await getFreshRiderLocation(order.assignment.riderId);
    if (!location) return { available: false, reason: "The assigned rider's latest GPS position is missing or stale." };
    return {
        available: true,
        rider_name: order.assignment.rider.user.name,
        lat: location.lat,
        lng: location.lng,
        updated_at: location.updatedAt,
    };
}

function statusTime(history, status) {
    const item = history.find((entry) => entry.toStatus === status);
    return item?.createdAt || null;
}

function threshold(name) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : null;
}

function classifyOrderDelay(order) {
    const history = order.statusHistory;
    const placedAt = statusTime(history, "PLACED");
    const acceptedAt = statusTime(history, "ACCEPTED");
    const readyAt = statusTime(history, "READY");
    const pickedUpAt = order.assignment?.pickedUpAt || statusTime(history, "PICKED_UP");
    const deliveredAt = order.assignment?.deliveredAt || statusTime(history, "DELIVERED");
    const rejectedAt = statusTime(history, "REJECTED");
    const cancelledAt = statusTime(history, "CANCELLED");
    const now = new Date();
    const stages = [];

    function addStage(category, startAt, endAt, cutoffAt, thresholdName) {
        if (!startAt) return;
        const thresholdMinutes = threshold(thresholdName);
        const elapsedMinutes = Math.max(0, (new Date(endAt || now).getTime() - new Date(startAt).getTime()) / 60000);
        const isActive = !endAt && order.status === cutoffAt;
        stages.push({
            category,
            started_at: startAt,
            ended_at: endAt || null,
            elapsed_minutes: Number(elapsedMinutes.toFixed(1)),
            threshold_minutes: thresholdMinutes,
            active: isActive,
            delay_confirmed: thresholdMinutes == null ? null : elapsedMinutes > thresholdMinutes,
            evidence: thresholdMinutes == null
                ? "The stage timestamps are recorded, but no threshold is configured for this stage."
                : `Recorded stage duration is ${elapsedMinutes.toFixed(1)} minutes; configured threshold is ${thresholdMinutes} minutes.`,
        });
    }

    addStage("RESTAURANT_ACCEPTANCE", placedAt || (order.status === "PLACED" ? order.createdAt : null), acceptedAt || rejectedAt || cancelledAt, "PLACED", "SUPPORT_RESTAURANT_ACCEPTANCE_DELAY_MINUTES");
    addStage("PREPARATION", acceptedAt, readyAt, "ACCEPTED", "SUPPORT_PREPARATION_DELAY_MINUTES");
    addStage("RIDER_ASSIGNMENT", readyAt, order.assignment?.assignedAt || pickedUpAt, "READY", "SUPPORT_RIDER_ASSIGNMENT_DELAY_MINUTES");
    addStage("DELIVERY", pickedUpAt, deliveredAt, "PICKED_UP", "SUPPORT_DELIVERY_DELAY_MINUTES");

    const confirmed = stages.filter((stage) => stage.delay_confirmed === true);
    const thresholdMissing = stages.some((stage) => stage.threshold_minutes == null);
    return {
        order_id: order.id,
        current_order_status: order.status,
        classification: confirmed.length ? "CONFIRMED_DELAY" : thresholdMissing ? "UNKNOWN_THRESHOLD_NOT_CONFIGURED" : stages.length ? "NO_DELAY_CONFIRMED" : "UNKNOWN",
        category: confirmed[0]?.category || (thresholdMissing ? "UNKNOWN" : "NONE_CONFIRMED"),
        confirmed_categories: confirmed.map((stage) => stage.category),
        stages,
        explanation: stages.length
            ? "Delay classification is based only on recorded lifecycle timestamps and configured thresholds."
            : "No lifecycle timestamps are available to classify a delay.",
    };
}

async function delayDetails(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        statusHistory: { orderBy: { createdAt: "asc" }, select: { toStatus: true, createdAt: true } },
        assignment: { select: { assignedAt: true, pickedUpAt: true, deliveredAt: true } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    return classifyOrderDelay(order);
}

async function orderContact(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        restaurant: { select: { name: true, phone: true } },
        assignment: { include: { rider: { include: { user: { select: { name: true } } } } } },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    const party = args.party === "rider"
        ? order.assignment && { name: order.assignment.rider.user.name, phone: order.assignment.rider.phone, label: "assigned rider" }
        : { name: order.restaurant.name, phone: order.restaurant.phone, label: "restaurant" };
    if (!party) return { available: false, reason: "No rider has accepted this delivery yet." };
    if (!party.phone) return { available: false, name: party.name, party: party.label, reason: "No contact number is saved for this account." };
    context.contacts.push({ name: party.name, phone: party.phone, party: party.label });
    return { available: true, name: party.name, party: party.label, contact_reference: `contact_${context.contacts.length}` };
}

async function restaurantSuggestions(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        select: { id: true, deliveryLat: true, deliveryLng: true },
    });
    if (!order) return { error: "The order is unavailable to this customer account." };
    if (order.deliveryLat == null || order.deliveryLng == null) return { suggestions: [], reason: "The saved delivery point has no coordinates." };

    const restaurants = await prisma.restaurant.findMany({
        where: {
            isActive: true,
            verificationStatus: "APPROVED",
            lat: { not: null },
            lng: { not: null },
            OR: [
                { name: { contains: args.query, mode: "insensitive" } },
                { address: { contains: args.query, mode: "insensitive" } },
                { menuItems: { some: { isAvailable: true, name: { contains: args.query, mode: "insensitive" } } } },
            ],
        },
        include: { menuItems: { where: { isAvailable: true }, select: { name: true }, take: 5 } },
        orderBy: { name: "asc" },
        take: 50,
    });

    const radiusKm = Number(process.env.DELIVERY_RADIUS_KM || process.env.DISPATCH_RADIUS_KM || 5);
    const near = { lat: order.deliveryLat, lng: order.deliveryLng };
    const suggestions = restaurants.map((restaurant) => ({
        id: restaurant.id,
        name: restaurant.name,
        address: restaurant.address,
        menu_items: restaurant.menuItems.map((item) => item.name),
        distance_km: Number(distanceKm(near, { lat: restaurant.lat, lng: restaurant.lng }).toFixed(1)),
    })).filter((restaurant) => restaurant.distance_km <= radiusKm).sort((a, b) => a.distance_km - b.distance_km).slice(0, 5);

    if (suggestions.length) {
        await prisma.restaurantSuggestion.createMany({
            data: suggestions.map((suggestion) => ({ orderId: order.id, restaurantId: suggestion.id })),
            skipDuplicates: true,
        });
    }
    return { order_id: order.id, delivery_radius_km: radiusKm, suggestions };
}

async function restaurantInstruction(args, context) {
    const order = await authorizedOrder(args.order_id, context, {
        statusHistory: { orderBy: { createdAt: "asc" }, select: { toStatus: true, createdAt: true } },
        assignment: { select: { status: true, assignedAt: true } },
    });
    if (!order) return { error: "The order is unavailable to this restaurant account." };
    const instructions = {
        PAYMENT_PENDING: "Payment has not been confirmed. Do not start preparation.",
        PLACED: "Review the paid order, then use the dashboard to Accept or Reject it.",
        ACCEPTED: "Prepare the items, then use the dashboard to mark the order Ready.",
        READY: order.assignment ? "Keep the packed order ready. A rider has accepted the delivery." : "Keep the packed order ready. Dispatch is looking for a rider.",
        PICKED_UP: "The rider picked up the order. No further restaurant action is needed.",
        DELIVERED: "The customer received the order. No further action is needed.",
        REJECTED: "The order was rejected. Check the payment and refund state in the dashboard.",
        CANCELLED: "The order was cancelled. No preparation action is needed.",
    };
    return {
        order_id: order.id,
        status: order.status,
        recent_statuses: order.statusHistory.slice(-5).map(({ toStatus, createdAt }) => ({ status: toStatus, at: createdAt })),
        instruction: instructions[order.status] || "Check the order in the restaurant dashboard.",
    };
}

const handlers = {
    get_order_details: async (rawArgs, context) => orderDetails(orderIdSchema.parse(rawArgs), context),
    get_restaurant_status: async (rawArgs, context) => restaurantStatus(orderIdSchema.parse(rawArgs), context),
    get_delivery_status: async (rawArgs, context) => deliveryStatus(orderIdSchema.parse(rawArgs), context),
    get_rider_location: async (rawArgs, context) => riderLocation(orderIdSchema.parse(rawArgs), context),
    classify_order_delay: async (rawArgs, context) => delayDetails(orderIdSchema.parse(rawArgs), context),
    get_order_contact: async (rawArgs, context) => {
        const parsed = orderIdSchema.extend({ party: z.enum(["rider", "restaurant"]) }).strict().parse(rawArgs);
        return orderContact(parsed, context);
    },
    search_restaurants: async (rawArgs, context) => {
        const parsed = orderIdSchema.extend({ query: searchSchema.shape.query }).strict().parse(rawArgs);
        return restaurantSuggestions(parsed, context);
    },
    get_restaurant_order_instruction: async (rawArgs, context) => restaurantInstruction(orderIdSchema.parse(rawArgs), context),
};

function toolsForRole(role) {
    return role === "RESTAURANT"
        ? toolDefinitions.filter((tool) => tool.name === "get_restaurant_order_instruction")
        : toolDefinitions.filter((tool) => tool.name !== "get_restaurant_order_instruction");
}

async function executeTool(name, rawArgs, context) {
    const handler = handlers[name];
    if (!handler) throw Object.assign(new Error("Unknown support function requested"), { code: "UNKNOWN_SUPPORT_TOOL" });
    return handler(rawArgs, context);
}

module.exports = { toolDefinitions, toolsForRole, executeTool };

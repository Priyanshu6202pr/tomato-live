const $ = (id) => document.getElementById(id);
const map = L.map("map", { zoomControl: true }).setView([25.5941, 85.1376], 12);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const markers = {};
let routeLine;
let riderLine;
let mode = "customer";
let currentOrderId = "";
let currentToken = "";
let currentRiderId = "";
let streamAbort;
let geoWatch;
let lastLocationSentAt = 0;
let latestPosition;
let locationTimer;
let offerTimer;
let lastSnapshot;

const locationIcon = (color, glyph) => L.divIcon({
    className: "tomato-map-icon",
    html: `<span style="display:grid;place-items:center;width:34px;height:34px;border:2px solid white;border-radius:50%;background:${color};box-shadow:0 1px 8px #17291c70;font-size:17px">${glyph}</span>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
});
const icons = { pickup: locationIcon("#e89b31", "🍽️"), rider: locationIcon("#2d83cb", "🏍️"), dropoff: locationIcon("#db5b4d", "🏠") };

function setMessage(text, error = false) {
    $("message").textContent = text;
    $("message").classList.toggle("error", error);
}

async function api(path, options = {}) {
    const response = await fetch(path, {
        ...options,
        headers: { Authorization: `Bearer ${currentToken}`, ...(options.headers || {}) },
    });
    const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || `Request failed (${response.status})`);
    return payload;
}

function setStatus(status) {
    $("statusText").textContent = (status || "Waiting for rider").replaceAll("_", " ");
    $("statusDot").classList.toggle("live", ["READY", "PICKED_UP"].includes(status));
    $("livePill").classList.toggle("live", Boolean(lastSnapshot?.assignment));
    $("livePill").innerHTML = lastSnapshot?.assignment ? "<i></i> Live" : "<i></i> Waiting";
    const assigned = Boolean(lastSnapshot?.assignment) && mode === "rider";
    $("actions").classList.toggle("hidden", !assigned);
    $("pickedUp").classList.toggle("hidden", !assigned || status !== "READY");
    $("delivered").classList.toggle("hidden", !assigned || status !== "PICKED_UP");
}

function updateMarker(name, location, icon, popup) {
    if (!location || !Number.isFinite(Number(location.lat)) || !Number.isFinite(Number(location.lng))) {
        if (markers[name]) { map.removeLayer(markers[name]); delete markers[name]; }
        return null;
    }
    const point = [Number(location.lat), Number(location.lng)];
    if (!markers[name]) markers[name] = L.marker(point, { icon }).addTo(map);
    else markers[name].setLatLng(point);
    const popupContent = document.createElement("span");
    popupContent.textContent = popup || location.label || name;
    markers[name].bindPopup(popupContent);
    return point;
}

function drawSnapshot(snapshot) {
    lastSnapshot = snapshot;
    $("mapTitle").textContent = snapshot.assignment?.rider?.name
        ? `Rider ${snapshot.assignment.rider.name} · ${snapshot.status.replaceAll("_", " ")}`
        : "Waiting for rider assignment";
    setStatus(snapshot.status);
    const pickup = updateMarker("pickup", snapshot.map?.pickup, icons.pickup, snapshot.map?.pickup?.label || "Restaurant pickup");
    const dropoff = updateMarker("dropoff", snapshot.map?.dropoff, icons.dropoff, snapshot.map?.dropoff?.label || "Delivery address");
    const rider = updateMarker("rider", snapshot.map?.rider, icons.rider, "Delivery rider");
    if (routeLine) map.removeLayer(routeLine);
    if (riderLine) map.removeLayer(riderLine);
    if (pickup && dropoff) routeLine = L.polyline([pickup, dropoff], { color: "#e89b31", weight: 4, opacity: .75, dashArray: "8 8" }).addTo(map);
    if (rider && dropoff) riderLine = L.polyline([rider, dropoff], { color: "#2d83cb", weight: 4, opacity: .9 }).addTo(map);
    const points = [pickup, dropoff, rider].filter(Boolean);
    if (points.length === 1) map.setView(points[0], 15);
    if (points.length > 1) map.fitBounds(L.latLngBounds(points).pad(.18));
    $("updatedAt").textContent = snapshot.map?.rider?.updated_at
        ? `GPS ${new Date(snapshot.map.rider.updated_at).toLocaleTimeString()}`
        : "No rider location yet";
    $("etaText").textContent = snapshot.eta_minutes == null
        ? "Distance and ETA appear after rider location is received"
        : `${(snapshot.distance_meters / 1000).toFixed(1)} km · about ${snapshot.eta_minutes} min remaining`;
    $("livePill").classList.toggle("live", Boolean(snapshot.assignment));
}

async function refreshSnapshot() {
    const snapshot = await api(`/api/orders/${encodeURIComponent(currentOrderId)}/tracking`);
    drawSnapshot(snapshot);
}

async function consumeSse() {
    streamAbort?.abort();
    streamAbort = new AbortController();
    while (!streamAbort.signal.aborted) {
        try {
            const response = await fetch(`/api/orders/${encodeURIComponent(currentOrderId)}/track`, {
                headers: { Authorization: `Bearer ${currentToken}`, Accept: "text/event-stream" },
                signal: streamAbort.signal,
            });
            if (!response.ok) {
                const payload = await response.json().catch(() => ({}));
                throw new Error(payload.error?.message || `Tracking stream failed (${response.status})`);
            }
            $("livePill").classList.add("live");
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            while (!streamAbort.signal.aborted) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const blocks = buffer.split("\n\n");
                buffer = blocks.pop() || "";
                for (const block of blocks) {
                    let eventName = "message";
                    const dataLines = [];
                    for (const line of block.split("\n")) {
                        if (line.startsWith("event: ")) eventName = line.slice(7).trim();
                        if (line.startsWith("data: ")) dataLines.push(line.slice(6));
                    }
                    if (!dataLines.length) continue;
                    const event = JSON.parse(dataLines.join("\n"));
                    if (eventName === "snapshot") drawSnapshot(event);
                    else if (eventName === "rider.location") {
                        await refreshSnapshot();
                    } else if (eventName === "assignment.created" || eventName === "order.status" || eventName === "order.complete") {
                        await refreshSnapshot();
                    }
                }
            }
        } catch (error) {
            if (streamAbort.signal.aborted) return;
            setMessage(error.message, true);
            await new Promise((resolve) => setTimeout(resolve, 2500));
        }
    }
}

async function connectMap(orderId = $("orderId").value.trim()) {
    currentOrderId = orderId;
    currentToken = $("token").value.trim();
    if (!currentOrderId || !currentToken) return setMessage("Enter an order ID and bearer token.", true);
    $("orderId").value = currentOrderId;
    try {
        await refreshSnapshot();
        setMessage("Connected. The map will update as the rider moves and the order changes.");
        consumeSse();
    } catch (error) { setMessage(error.message, true); }
}

async function sendLocation(position) {
    const now = Date.now();
    if (now - lastLocationSentAt < 5000) return;
    lastLocationSentAt = now;
    try {
        const lat = position.coords.latitude;
        const lng = position.coords.longitude;
        await api(`/api/riders/${encodeURIComponent(currentRiderId)}/location`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ lat, lng }),
        });
    } catch (error) { setMessage(`Location update: ${error.message}`, true); }
}

async function goOnline() {
    currentToken = $("token").value.trim();
    currentRiderId = $("riderId").value.trim();
    if (!currentToken || !currentRiderId) return setMessage("Enter the rider token and rider profile ID.", true);
    if (!navigator.geolocation) return setMessage("This browser does not provide geolocation.", true);
    try {
        await api(`/api/riders/${encodeURIComponent(currentRiderId)}/availability`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isOnline: true, isAvailable: true }),
        });
        if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch);
        geoWatch = navigator.geolocation.watchPosition((position) => { latestPosition = position; sendLocation(position); }, (error) => setMessage(`GPS error: ${error.message}`, true), { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 });
        if (locationTimer) clearInterval(locationTimer);
        locationTimer = setInterval(() => { if (latestPosition) sendLocation(latestPosition); }, 5000);
        setMessage("You are online. Location is sent about every five seconds.");
        watchOffers();
    } catch (error) { setMessage(error.message, true); }
}

async function watchOffers() {
    clearInterval(offerTimer);
    const check = async () => {
        try {
            const result = await api(`/api/riders/${encodeURIComponent(currentRiderId)}/offers`);
            $("offers").replaceChildren();
            for (const offer of result.offers || []) {
                const row = document.createElement("div");
                row.className = "offer";
                const text = document.createElement("span");
                text.textContent = `Order ${offer.order_id.slice(0, 8)} · expires ${new Date(offer.expires_at).toLocaleTimeString()}`;
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = "Accept";
                button.addEventListener("click", async () => {
                    try {
                        await api(`/api/riders/${encodeURIComponent(currentRiderId)}/offers/${encodeURIComponent(offer.offer_id)}/accept`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
                        await connectMap(offer.order_id);
                        setMessage("Order accepted. Keep location sharing on during delivery.");
                        await check();
                    } catch (error) { setMessage(error.message, true); }
                });
                const decline = document.createElement("button");
                decline.type = "button";
                decline.className = "decline-button";
                decline.textContent = "Decline";
                decline.addEventListener("click", async () => {
                    try {
                        await api(`/api/riders/${encodeURIComponent(currentRiderId)}/offers/${encodeURIComponent(offer.offer_id)}/decline`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
                        await check();
                    } catch (error) { setMessage(error.message, true); }
                });
                const actions = document.createElement("span");
                actions.append(button, decline);
                row.append(text, actions);
                $("offers").append(row);
            }
        } catch (error) { setMessage(error.message, true); }
    };
    await check();
    offerTimer = setInterval(check, 3000);
}

async function updateOrderStatus(status) {
    try {
        await api(`/api/orders/${encodeURIComponent(currentOrderId)}/status`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }),
        });
        await refreshSnapshot();
        setMessage(`Order marked ${status.toLowerCase().replaceAll("_", " ")}.`);
    } catch (error) { setMessage(error.message, true); }
}

$("customerTab").addEventListener("click", () => {
    mode = "customer";
    $("customerTab").classList.add("active"); $("riderTab").classList.remove("active");
    $("riderFields").classList.add("hidden"); $("actions").classList.add("hidden");
});
$("riderTab").addEventListener("click", () => {
    mode = "rider";
    $("riderTab").classList.add("active"); $("customerTab").classList.remove("active");
    $("riderFields").classList.remove("hidden");
    setStatus(lastSnapshot?.status);
});
$("connect").addEventListener("click", () => connectMap());
$("goOnline").addEventListener("click", goOnline);
$("pickedUp").addEventListener("click", () => updateOrderStatus("PICKED_UP"));
$("delivered").addEventListener("click", () => updateOrderStatus("DELIVERED"));

const initialOrderId = new URLSearchParams(window.location.search).get("orderId");
if (initialOrderId) $("orderId").value = initialOrderId;
setInterval(() => map.invalidateSize(), 1500);

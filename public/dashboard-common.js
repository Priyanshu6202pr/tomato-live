(function () {
    async function request(path, { token, method = "GET", body, headers = {} } = {}) {
        const response = await fetch(path, {
            method,
            headers: {
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...headers,
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error?.message || `Request failed (${response.status})`);
        return payload;
    }

    function makeMap(elementId, center = [25.5941, 85.1376], zoom = 12, onClick) {
        const map = L.map(elementId).setView(center, zoom);
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }).addTo(map);
        if (onClick) map.on("click", (event) => onClick(event.latlng));
        return map;
    }

    function marker(map, position, label, color = "#237b4b") {
        if (!position || position.lat == null || position.lng == null) return null;
        const result = L.circleMarker([Number(position.lat), Number(position.lng)], {
            radius: 8, color: "#fff", weight: 3, fillColor: color, fillOpacity: 1,
        }).addTo(map);
        const popup = document.createElement("span");
        popup.textContent = label || "Map location";
        result.bindPopup(popup);
        return result;
    }

    async function searchAddress(query) {
        const response = await request(`/api/geocode/search?q=${encodeURIComponent(query)}`);
        return response.results || [];
    }

    async function streamOrder(orderId, token, onEvent, signal) {
        const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/track`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
            signal,
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.error?.message || `Tracking failed (${response.status})`);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) return;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split("\n\n");
            buffer = blocks.pop() || "";
            for (const block of blocks) {
                let name = "message";
                const data = [];
                for (const line of block.split("\n")) {
                    if (line.startsWith("event: ")) name = line.slice(7).trim();
                    if (line.startsWith("data: ")) data.push(line.slice(6));
                }
                if (data.length) onEvent(name, JSON.parse(data.join("\n")));
            }
        }
    }

    function setMessage(element, message, error = false) {
        element.textContent = message;
        element.classList.toggle("error", error);
    }

    function money(value) { return `₹${Number(value).toFixed(2)}`; }
    function statusLabel(value) { return String(value || "").replaceAll("_", " ").toLowerCase(); }

    window.Tomato = { request, makeMap, marker, searchAddress, streamOrder, setMessage, money, statusLabel };
})();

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

    function marker(map, position, label, kind = "restaurant") {
        if (!position || position.lat == null || position.lng == null) return null;
        const glyphs = { restaurant: "🍽️", home: "🏠", rider: "🏍️" };
        const result = L.marker([Number(position.lat), Number(position.lng)], {
            title: label || "Map location",
            icon: L.divIcon({
                className: `tomato-location-icon tomato-location-${kind}`,
                html: `<span aria-hidden="true">${glyphs[kind] || glyphs.restaurant}</span>`,
                iconSize: [38, 42],
                iconAnchor: [19, 39],
                popupAnchor: [0, -34],
            }),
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

    async function reverseAddress(lat, lng) {
        const query = new URLSearchParams({ lat: String(lat), lng: String(lng) });
        const response = await request(`/api/geocode/reverse?${query}`);
        return response.place;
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

    window.Tomato = { request, makeMap, marker, searchAddress, reverseAddress, streamOrder, setMessage, money, statusLabel };
})();

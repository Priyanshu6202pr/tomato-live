(function () {
    const role = document.body.dataset.role;
    if (!["customer", "restaurant"].includes(role)) return;
    const $ = (id) => document.getElementById(id);
    const tokenKey = `tomato.${role}.token`;
    let activeOrderId = "";
    let chatGeneration = 0;

    function welcome() {
        $("supportMessages").replaceChildren();
        const note = document.createElement("div");
        note.className = "support-welcome";
        note.textContent = role === "customer"
            ? "Ask where your order is, why it is late, or whether a rider has been assigned."
            : "Ask for the next valid restaurant action on one of your orders.";
        $("supportMessages").append(note);
    }

    function refreshRestaurantOrders() {
        if (role !== "restaurant") return;
        const select = $("supportOrderSelect");
        const previous = select.value;
        select.replaceChildren();
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Select an active order";
        select.append(placeholder);
        for (const order of window.tomatoRestaurantOrderOptions?.() || []) {
            const option = document.createElement("option");
            option.value = order.id;
            option.textContent = `Order ${order.id.slice(0, 8).toUpperCase()} · ${order.status}`;
            select.append(option);
        }
        if ([...select.options].some((option) => option.value === previous)) select.value = previous;
    }

    function appendMessage(role, text, extraClass = "") {
        const node = document.createElement("div");
        node.className = `support-message ${role}${extraClass ? ` ${extraClass}` : ""}`;
        node.textContent = text;
        $("supportMessages").append(node);
        $("supportMessages").scrollTop = $("supportMessages").scrollHeight;
        return node;
    }

    function appendContacts(contacts) {
        for (const contact of contacts || []) {
            const card = document.createElement("article");
            card.className = "support-contact";
            const label = document.createElement("strong");
            label.textContent = `${contact.name} · ${contact.party}`;
            const link = document.createElement("a");
            link.href = `tel:${String(contact.phone).replace(/[^+\d]/g, "")}`;
            link.textContent = contact.phone;
            card.append(label, link);
            $("supportMessages").append(card);
        }
        $("supportMessages").scrollTop = $("supportMessages").scrollHeight;
    }

    function appendSuggestions(suggestions) {
        for (const suggestion of suggestions || []) {
            const card = document.createElement("article");
            card.className = "support-suggestion";
            const name = document.createElement("strong");
            name.textContent = suggestion.name;
            const address = document.createElement("span");
            address.textContent = suggestion.address;
            const menu = document.createElement("span");
            menu.textContent = suggestion.menu_items?.length ? `Menu: ${suggestion.menu_items.join(", ")}` : "Verified restaurant";
            const distance = document.createElement("span");
            distance.textContent = `${suggestion.distance_km} km from your delivery address`;
            const notify = document.createElement("button");
            notify.type = "button";
            notify.className = "button secondary small";
            notify.textContent = "Notify restaurant";
            notify.addEventListener("click", async () => {
                notify.disabled = true;
                try {
                    const result = await window.Tomato.request("/api/support/suggestions/notify", {
                        token: sessionStorage.getItem(tokenKey),
                        method: "POST",
                        body: { order_id: activeOrderId, restaurant_id: suggestion.id },
                    });
                    notify.textContent = "Restaurant notified";
                    appendMessage("assistant", `${result.restaurant} has been notified of your interest.`);
                } catch (error) {
                    notify.disabled = false;
                    appendMessage("assistant", error.message);
                }
            });
            card.append(name, address, menu, distance, notify);
            $("supportMessages").append(card);
        }
        $("supportMessages").scrollTop = $("supportMessages").scrollHeight;
    }

    $("supportLauncher").addEventListener("click", () => {
        if (!sessionStorage.getItem(tokenKey)) return;
        refreshRestaurantOrders();
        $("supportPanel").classList.remove("hidden");
        $("supportLauncher").classList.add("hidden");
        $("supportInput").focus();
    });

    $("supportForm").addEventListener("submit", async (event) => {
        event.preventDefault();
        const question = $("supportInput").value.trim();
        const token = sessionStorage.getItem(tokenKey);
        const context = role === "customer"
            ? (window.tomatoSupportContext?.() || {})
            : { order_id: $("supportOrderSelect").value };
        if (!question || !token) return;
        if (!context.order_id) {
            appendMessage("assistant", role === "customer"
                ? "Place an order first, then ask support about that order."
                : "Select one of your active orders first.");
            return;
        }

        activeOrderId = context.order_id;
        const generation = chatGeneration;
        appendMessage("user", question);
        const loading = appendMessage("assistant", "Checking your order data…", "support-loading");
        $("supportInput").value = "";
        $("supportInput").disabled = true;
        $("supportSend").disabled = true;
        try {
            const endpoint = role === "customer" ? "/api/support/ask" : "/api/support/restaurant-ask";
            const result = await window.Tomato.request(endpoint, {
                token,
                method: "POST",
                body: { order_id: activeOrderId, question },
            });
            if (generation !== chatGeneration) return;
            loading.remove();
            appendMessage("assistant", result.answer);
            if (role === "customer") {
                appendContacts(result.contacts);
                appendSuggestions(result.suggestions);
            }
        } catch (error) {
            if (generation !== chatGeneration) return;
            loading.remove();
            appendMessage("assistant", error.message);
        } finally {
            if (generation === chatGeneration) {
                $("supportSend").disabled = false;
                $("supportInput").disabled = false;
                $("supportInput").focus();
            }
        }
    });

    $("supportExit").addEventListener("click", () => {
        chatGeneration += 1;
        activeOrderId = "";
        welcome();
        $("supportInput").disabled = false;
        $("supportSend").disabled = false;
        $("supportPanel").classList.add("hidden");
        $("supportLauncher").classList.remove("hidden");
    });

    window.addEventListener("tomato:session-ready", () => $("supportLauncher").classList.remove("hidden"));
    window.addEventListener("tomato:restaurant-orders-updated", refreshRestaurantOrders);
    const authTimer = setInterval(() => {
        if (!sessionStorage.getItem(tokenKey)) return;
        if (document.getElementById("app")?.classList.contains("hidden")) return;
        $("supportLauncher").classList.remove("hidden");
        clearInterval(authTimer);
    }, 500);
    welcome();
})();

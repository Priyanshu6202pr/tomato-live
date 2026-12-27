(function () {
    if (document.body.dataset.role !== "restaurant") return;
    const tokenKey = "tomato.restaurant.token";
    const root = document.getElementById("notificationList");
    const refreshButton = document.getElementById("refreshNotifications");
    let timer;
    let authTimer;

    function makeButton(label, handler) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "button secondary small";
        button.textContent = label;
        button.addEventListener("click", handler);
        return button;
    }

    async function refresh() {
        const token = sessionStorage.getItem(tokenKey);
        if (!token) return;
        try {
            const result = await window.Tomato.request("/api/notifications", { token });
            root.replaceChildren();
            if (!result.notifications.length) {
                const empty = document.createElement("div");
                empty.className = "empty";
                empty.textContent = "No customer notifications.";
                root.append(empty);
                return;
            }
            for (const item of result.notifications) {
                const card = document.createElement("article");
                card.className = `order-card support-notification${item.read_at ? " read" : ""}`;
                const title = document.createElement("strong");
                title.textContent = item.title;
                const body = document.createElement("div");
                body.className = "subtle";
                body.textContent = item.body;
                const time = document.createElement("div");
                time.className = "subtle";
                time.textContent = new Date(item.created_at).toLocaleString();
                card.append(title, body, time);
                if (!item.read_at) {
                    card.append(makeButton("Mark read", async () => {
                        try {
                            await window.Tomato.request(`/api/notifications/${encodeURIComponent(item.id)}/read`, {
                                token: sessionStorage.getItem(tokenKey),
                                method: "PATCH",
                                body: {},
                            });
                            await refresh();
                        } catch (error) {
                            body.textContent = error.message;
                        }
                    }));
                }
                root.append(card);
            }
        } catch (error) {
            if (error.message.includes("permission") || error.message.includes("approved")) return;
            root.textContent = error.message;
        }
    }

    function start() {
        if (!sessionStorage.getItem(tokenKey)) return;
        if (authTimer) clearInterval(authTimer);
        authTimer = null;
        refresh();
        if (!timer) timer = setInterval(refresh, 10_000);
    }

    refreshButton.addEventListener("click", refresh);
    window.addEventListener("tomato:session-ready", start);
    window.addEventListener("beforeunload", () => clearInterval(timer));
    authTimer = setInterval(start, 1_000);
    start();
})();

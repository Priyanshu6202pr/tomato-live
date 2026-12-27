const express = require("express");
const path = require("node:path");
const cors = require("cors");
const helmet = require("helmet");
const authRoutes = require("./modules/auth/routes");
const evalRoutes = require("./modules/eval/routes");
const adminRoutes = require("./modules/admin/routes");
const restaurantRoutes = require("./modules/restaurants/routes");
const orderRoutes = require("./modules/orders/routes");
const paymentRoutes = require("./modules/payments/routes");
const riderRoutes = require("./modules/riders/routes");
const trackingRoutes = require("./modules/orders/tracking-routes");
const geocodeRoutes = require("./modules/geocode/routes");
const supportRoutes = require("./modules/support/support.routes");
const notificationRoutes = require("./modules/notifications/routes");
const errorHandler = require("./middleware/error-handler");

const app = express();

app.use(helmet({
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            baseUri: ["'self'"],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"],
            scriptSrc: ["'self'", "https://unpkg.com"],
            styleSrc: ["'self'", "https://unpkg.com", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "https://unpkg.com", "https://tile.openstreetmap.org"],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", "data:"],
        },
    },
}));
app.use(cors());
app.use(express.json({
    limit: "1mb",
    verify: (req, res, buffer) => {
        if (req.originalUrl === "/api/payments/webhook") req.rawBody = Buffer.from(buffer);
    },
}));

app.get("/health", (req, res) => {
    res.status(200).json({ status: "OK", message: "Tomato Live API is running" });
});
app.use(express.static(path.join(__dirname, "../public"), { index: false }));
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "../public/index.html")));
app.get("/tracking", (req, res) => res.sendFile(path.join(__dirname, "../public/tracking.html")));
app.get("/customer", (req, res) => res.sendFile(path.join(__dirname, "../public/customer.html")));
app.get("/restaurant", (req, res) => res.sendFile(path.join(__dirname, "../public/restaurant.html")));
app.get("/rider", (req, res) => res.sendFile(path.join(__dirname, "../public/rider.html")));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "../public/admin.html")));

app.use("/api/auth", authRoutes);
app.use("/api/eval", evalRoutes);
app.use("/api/geocode", geocodeRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api", restaurantRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/orders", trackingRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/riders", riderRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/notifications", notificationRoutes);

app.use((req, res, next) => {
    next({ status: 404, code: "NOT_FOUND", message: "Route not found" });
});
app.use(errorHandler);


module.exports = app;

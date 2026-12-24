const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const authRoutes = require("./modules/auth/routes");
const evalRoutes = require("./modules/eval/routes");
const adminRoutes = require("./modules/admin/routes");
const restaurantRoutes = require("./modules/restaurants/routes");
const orderRoutes = require("./modules/orders/routes");
const paymentRoutes = require("./modules/payments/routes");
const errorHandler = require("./middleware/error-handler");

const app = express();

app.use(helmet());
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

app.use("/api/auth", authRoutes);
app.use("/api/eval", evalRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api", restaurantRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);

app.use((req, res, next) => {
    next({ status: 404, code: "NOT_FOUND", message: "Route not found" });
});
app.use(errorHandler);

module.exports = app;

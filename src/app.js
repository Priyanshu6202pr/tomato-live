const express = require('express');
const redis = require('./config/redis');
const cors = require('cors');
const helmet = require('helmet');

const app = express();
    
// Middleware
app.use(cors());
app.use(helmet());
app.use(express.json());

app.get("/health", (req, res) => {
    res.status(200).json({
        status: "OK",
        message: "Tomato Live API is running"
    });
});

module.exports = app;  
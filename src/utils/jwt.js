const jwt = require("jsonwebtoken");

function getJwtSecret() {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
        throw new Error("JWT_SECRET is not configured");
    }
    return secret;
}

function signToken(user) {
    return jwt.sign(
        { role: user.role },
        getJwtSecret(),
        { subject: user.id, expiresIn: process.env.JWT_EXPIRES_IN || "1d" }
    );
}

function verifyToken(token) {
    return jwt.verify(token, getJwtSecret());
}

module.exports = { signToken, verifyToken };

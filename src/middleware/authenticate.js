const { verifyToken } = require("../utils/jwt");

function authenticate(req, res, next) {
    const authorization = req.get("authorization");
    const match = authorization && authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        return next({ status: 401, code: "UNAUTHORIZED", message: "Bearer token required" });
    }

    try {
        const payload = verifyToken(match[1]);
        if (!payload.sub || !payload.role) {
            return next({ status: 401, code: "INVALID_TOKEN", message: "Invalid or expired token" });
        }
        req.actor = { id: payload.sub, role: payload.role };
        return next();
    } catch {
        return next({ status: 401, code: "INVALID_TOKEN", message: "Invalid or expired token" });
    }
}

function requireRole(...roles) {
    return (req, res, next) => {
        if (!req.actor) {
            return next({ status: 401, code: "UNAUTHORIZED", message: "Authentication required" });
        }
        if (!roles.includes(req.actor.role)) {
            return next({ status: 403, code: "FORBIDDEN", message: "You do not have permission to perform this action" });
        }
        return next();
    };
}

module.exports = { authenticate, requireRole };

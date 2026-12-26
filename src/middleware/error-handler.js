const { ZodError } = require("zod");

function errorHandler(error, req, res, next) {
    if (res.headersSent) return next(error);

    if (error instanceof ZodError) {
        return res.status(422).json({
            error: {
                code: "VALIDATION_ERROR",
                message: "Request validation failed",
                details: error.issues.map((issue) => ({
                    field: issue.path.join("."),
                    message: issue.message,
                })),
            },
        });
    }

    if (error.code === "P2002") {
        return res.status(409).json({
            error: { code: "CONFLICT", message: "A record with these details already exists" },
        });
    }

    if (error.code === "P2025") {
        return res.status(404).json({ error: { code: "NOT_FOUND", message: "The requested record was not found" } });
    }

    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error("Request failed:", error);
    return res.status(status).json({
        error: {
            code: error.code || "INTERNAL_SERVER_ERROR",
            message: status >= 500 && process.env.NODE_ENV === "production" ? "An unexpected error occurred" : error.message,
            ...(error.details ? { details: error.details } : {}),
        },
    });
}

module.exports = errorHandler;

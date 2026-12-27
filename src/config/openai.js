const OpenAI = require("openai");

let client;

function getOpenAIClient() {
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
        throw Object.assign(new Error("AI support is not configured. Add OPENAI_API_KEY to the backend .env."), {
            status: 503,
            code: "AI_NOT_CONFIGURED",
        });
    }
    if (!client) {
        client = new OpenAI({ apiKey, timeout: 30_000, maxRetries: 1 });
    }
    return client;
}

module.exports = { getOpenAIClient };

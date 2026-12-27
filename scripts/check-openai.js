require("dotenv").config();

const { getOpenAIClient } = require("../src/config/openai");

async function main() {
    const client = getOpenAIClient();
    await client.responses.create({
        model: process.env.OPENAI_MODEL || "gpt-6.1-terra",
        input: "Reply with OK.",
        max_output_tokens: 20,
        store: false,
    });
    console.log("OpenAI API connectivity successful.");
}

main().catch((error) => {
    if (error.code === "AI_NOT_CONFIGURED") {
        console.error("OpenAI API key is missing. Add OPENAI_API_KEY to .env first.");
    } else if (error.status === 404 && error.code === "model_not_found") {
        console.error(`The API key's project cannot use ${process.env.OPENAI_MODEL || "gpt-6.1-terra"}. Check model access or OPENAI_MODEL.`);
    } else {
        console.error("OpenAI API connectivity failed:", error.status || "network error", error.code || error.name);
    }
    process.exitCode = 1;
});

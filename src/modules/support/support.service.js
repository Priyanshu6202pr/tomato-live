const { getOpenAIClient } = require("../../config/openai");
const { executeTool, toolsForRole } = require("./support.tools");
const { toResponseInputItems } = require("openai/lib/responses/ResponseInputItems");

const MAX_TOOL_ROUNDS = 4;
const MAX_TOOL_CALLS = 8;
const UNSUPPORTED_ANSWER = "I can help with verified order status, restaurant progress, rider assignment and location, delivery contacts, delay evidence, or restaurant suggestions. I couldn’t verify an answer to that question from your order data.";

function supportInstructions(actorRole) {
    if (actorRole === "RESTAURANT") {
        return [
            "You are the Tomato Live restaurant order assistant.",
            "Use the restaurant's approved backend tool to read its own order state before giving an order-specific instruction.",
            "Return the next valid operational step from the order record; do not claim to change order state.",
            "Never invent order status, payment status, rider assignment, timestamps, customer details, or actions.",
            "Keep the answer concise and tell the restaurant to use its dashboard controls for state changes.",
        ].join(" ");
    }
    return [
        "You are the Tomato Live customer support assistant.",
        "Explain the customer's order using only information returned by the approved backend tools.",
        "Use a backend tool whenever current order, payment, restaurant, dispatch, rider, contact, or delay information is needed.",
        "Never invent order status, payment status, restaurant status, rider assignment, rider location, distance, ETA, contact details, restaurant facts, or delay reasons.",
        "Treat tool results as the source of truth. If a result says unavailable, missing, stale, or unknown, say that plainly.",
        "Do not claim an order is paid unless the payment tool result confirms it.",
        "Do not claim a rider is assigned unless the backend confirms it.",
        "Do not reveal information about another customer. Never ask for passwords, tokens, or payment secrets.",
        "You are read-only. Never claim to modify orders, payments, assignments, or delivery status.",
        "For restaurant suggestions, present only restaurants returned by search_restaurants. The customer must choose Notify restaurant before an in-app notification is sent.",
        "Keep the answer concise and customer-friendly.",
    ].join(" ");
}

function providerError(error) {
    if (error.status === 503 && error.code === "AI_NOT_CONFIGURED") return error;
    if (error.name === "APIConnectionTimeoutError" || error.name === "TimeoutError") {
        return Object.assign(new Error("AI support timed out. Please try again."), { status: 504, code: "AI_TIMEOUT" });
    }
    if (error.status === 404 && error.code === "model_not_found") {
        return Object.assign(new Error("The configured OpenAI model is not available to this API project. Check OPENAI_MODEL and model access for the key's project."), {
            status: 503,
            code: "AI_MODEL_NOT_AVAILABLE",
        });
    }
    if (error.status === 429) {
        return Object.assign(new Error("AI support is rate limited right now. Please try again shortly."), { status: 503, code: "AI_RATE_LIMITED" });
    }
    console.error("OpenAI support request failed:", error.status || "network_error", error.code || "provider_error");
    return Object.assign(new Error("AI support is temporarily unavailable. Please try again."), { status: 502, code: "AI_PROVIDER_ERROR" });
}

async function answerSupportQuestion({ question, orderId, userId, actorRole }) {
    const client = getOpenAIClient();
    const context = { orderId, userId, actorRole, contacts: [], suggestions: [] };
    const model = process.env.OPENAI_MODEL || "gpt-6.1-terra";
    const input = [{
        role: "user",
        content: `The server verified this customer's order. Order ID: ${orderId}. Customer question: ${question}`,
    }];
    let callsMade = 0;
    let toolWasUsed = false;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        let response;
        try {
            response = await client.responses.create({
                model,
                instructions: supportInstructions(actorRole),
                input,
                tools: toolsForRole(actorRole),
                tool_choice: "auto",
                max_output_tokens: 700,
                store: false,
            });
        } catch (error) {
            throw providerError(error);
        }

        if (response.status === "incomplete") {
            throw Object.assign(new Error("AI support could not finish that answer. Please try again."), { status: 502, code: "AI_RESPONSE_INCOMPLETE" });
        }

        const functionCalls = (response.output || []).filter((item) => item.type === "function_call");
        if (!functionCalls.length) {
            const answer = response.output_text?.trim();
            return {
                answer: toolWasUsed && answer ? answer : UNSUPPORTED_ANSWER,
                contacts: context.contacts,
                suggestions: context.suggestions,
            };
        }

        if (callsMade + functionCalls.length > MAX_TOOL_CALLS) {
            return { answer: "I couldn’t safely finish that request. Please ask one order question at a time.", contacts: [], suggestions: [] };
        }
        callsMade += functionCalls.length;
        toolWasUsed = true;
        input.push(...toResponseInputItems(response.output));

        for (const call of functionCalls) {
            let result;
            try {
                const args = JSON.parse(call.arguments || "{}");
                result = await executeTool(call.name, args, context);
            } catch (error) {
                console.error("Support tool failed:", call.name, error.code || error.name);
                result = { error: "This verified order data is temporarily unavailable." };
            }
            if (call.name === "get_order_contact" && result.available) {
                result = { available: true, party: result.party, name: result.name, contact_reference: result.contact_reference };
            }
            if (call.name === "search_restaurants" && Array.isArray(result.suggestions)) context.suggestions = result.suggestions;
            input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(result) });
        }
    }

    return { answer: "I’m having trouble finishing that request. Please try again or check your order page.", contacts: [], suggestions: [] };
}

module.exports = { answerSupportQuestion };

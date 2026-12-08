"use strict";

/**
 * OpenAI is the only language model. callJson() returns an object that
 * conforms to a JSON schema, using strict structured outputs, so the model can
 * only fill the keys the schema defines.
 */

const config = require("./config");

class LlmError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!e.retryable || i === attempts - 1) break;
      await sleep(900 * 2 ** i);
    }
  }
  throw last;
}

async function post(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.llm.timeoutMs);
  let res;
  try {
    res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.llm.openaiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    const err = new LlmError("llm_unreachable", e.name === "AbortError" ? "The language model timed out." : `Could not reach the language model: ${e.message}`);
    err.retryable = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    const err = new LlmError(res.status === 401 ? "llm_auth" : "llm_error", res.status === 401 ? "OpenAI rejected the API key (401). Check OPENAI_API_KEY in .env." : `Language model error (${res.status}). ${text}`);
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }
  return res.json();
}

// Reasoning-style models reject `temperature`.
const isReasoningModel = (m) => /^(o\d|gpt-5)/i.test(m);

async function callJson({ system, user, name, schema, maxTokens = 16000 }) {
  if (!config.llmReady) {
    throw new LlmError("llm_not_configured", "OpenAI is not configured (set OPENAI_API_KEY in .env).");
  }

  const model = config.llm.model;
  const body = {
    model,
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
    max_completion_tokens: Math.min(maxTokens, 16000), // gpt-4o caps output at 16,384
  };
  if (!isReasoningModel(model)) body.temperature = 0;

  const data = await withRetry(() => post(body));
  const choice = data.choices?.[0];

  if (choice?.message?.refusal) throw new LlmError("llm_refused", `The model declined to process this document: ${choice.message.refusal}`);
  if (choice?.finish_reason === "length") throw new LlmError("llm_truncated", "The document is too large to extract in one pass (the model output was cut off).");
  try {
    return JSON.parse(choice?.message?.content || "");
  } catch {
    throw new LlmError("llm_bad_output", "The model did not return valid JSON.");
  }
}

module.exports = { callJson, LlmError };

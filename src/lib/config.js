"use strict";

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });

function num(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const config = {
  port: num("PORT", 5003),
  apiKey: process.env.API_KEY || "",
  maxFiles: Math.floor(num("MAX_FILES", 10)),
  host: process.env.HOST || "127.0.0.1", // local only unless deliberately widened
  // Vercel refuses request bodies over 4.5 MB, so the limit is 4 MB there.
  maxBytes: Math.round(Math.min(num("MAX_UPLOAD_MB", 25), process.env.VERCEL ? 4 : Infinity) * 1024 * 1024),
  maxPages: Math.floor(num("MAX_PAGES", 100)), // cost and latency guard

  azure: {
    endpoint: (process.env.AZURE_DI_ENDPOINT || "").replace(/\/+$/, ""),
    key: process.env.AZURE_DI_KEY || "",
    apiVersion: process.env.AZURE_DI_API_VERSION || "2024-11-30",
    pollMs: 1500,
    rateLimitWaitMs: 3000, // default wait when Azure returns 429 without Retry-After
    timeoutMs: 180000,
  },

  // OpenAI is the only language model; Azure is used for OCR only.
  llm: {
    openaiKey: process.env.OPENAI_API_KEY || "",
    model: "gpt-4o", // fixed on purpose: every AI task uses gpt-4o, whatever OPENAI_MODEL says
    timeoutMs: 120000,
  },

  gate: {
    // Below this the document is never extracted; it goes to a reviewer.
    minConfidence: num("GATE_MIN_CONFIDENCE", 0.7),
    // OCR text shorter than this is treated as unreadable / blank.
    minChars: num("MIN_OCR_CHARS", 25),
    maxPromptChars: num("MAX_PROMPT_CHARS", 350000),
  },

  templatesDir: path.join(__dirname, "..", "templates"),
};

config.azureReady = Boolean(config.azure.endpoint && config.azure.key);
config.llmReady = Boolean(config.llm.openaiKey);

module.exports = config;

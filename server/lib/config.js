"use strict";

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });

const root = path.join(__dirname, "..", "..");

function num(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const config = {
  port: num("PORT", 5000),
  maxBytes: Math.round(num("MAX_UPLOAD_MB", 4.5) * 1024 * 1024),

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
    model: process.env.OPENAI_MODEL || "gpt-4o",
    timeoutMs: 120000,
  },

  gate: {
    // Below this the document is never extracted; it goes to a reviewer.
    minConfidence: num("GATE_MIN_CONFIDENCE", 0.7),
    // OCR text shorter than this is treated as unreadable / blank.
    minChars: num("MIN_OCR_CHARS", 25),
    maxPromptChars: num("MAX_PROMPT_CHARS", 350000),
  },

  templatesDir: path.join(root, "server", "templates"),
  fixtureDirs: [
    { id: "round1", label: "Round 1 · general", dir: process.env.FIXTURES_ROUND1 || path.join(root, "..", "Test Docs", "test_docs") },
    { id: "round2", label: "Round 2 · ledger", dir: process.env.FIXTURES_ROUND2 || path.join(root, "..", "Test Docs", "test_docs_round2") },
  ],
};

config.azureReady = Boolean(config.azure.endpoint && config.azure.key);
config.llmReady = Boolean(config.llm.openaiKey);

module.exports = config;

"use strict";

/** The v4 web app: serves the page, analyses one file at a time, recalculates the case. */

const path = require("path");
const fs = require("fs");
const express = require("express");
const multer = require("multer");
const config = require("./lib/config");
const pipeline = require("./lib/pipeline");
const templates = require("./lib/templates");
const categories = require("./lib/categories");
const { evaluateDocuments, describe, InputError } = require("./index");

const root = path.join(__dirname, "..");
const app = express();
app.disable("x-powered-by");
app.use(express.static(path.join(root, "public")));
require("./lib/auth").routes(app, express);

// Memory only: the server keeps no copy of any document.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxBytes + 1024 * 1024 } });

/* ------------------------------- samples ------------------------------- */

const SAMPLE_EXT = /\.(pdf|png|jpe?g|tiff?|bmp|heic|heif|docx|xlsx|pptx|html?)$/i;
const SAMPLE_DIRS = ["test_docs", "test_docs_round2"].map((d) => path.join(root, "..", "Test Docs", d));

function samples() {
  return SAMPLE_DIRS.flatMap((dir, set) => {
    try {
      return fs.readdirSync(dir).filter((f) => SAMPLE_EXT.test(f)).sort().map((name) => ({ set, name }));
    } catch {
      return []; // folder not present on this machine
    }
  });
}

function samplePath(set, name) {
  const dir = SAMPLE_DIRS[Number(set)];
  if (!dir) return null;
  const safe = path.basename(name); // no path traversal
  const full = path.join(dir, safe);
  return SAMPLE_EXT.test(safe) && fs.existsSync(full) ? full : null;
}

app.get("/api/status", (_req, res) => res.json({ ...describe(), samples: samples() }));

app.get("/api/sample/:set/:name", (req, res) => {
  const p = samplePath(req.params.set, req.params.name);
  if (!p) return res.status(404).json({ error: "Sample not found." });
  res.sendFile(p);
});

/* ------------------------------- analysis ------------------------------ */

/** Progress as newline-delimited JSON, then the result for this one file. */
/** A reviewer's "read this document again as category X", or null for a normal upload. */
function reread(body) {
  if (!body?.only) return null;
  let only;
  try {
    only = JSON.parse(body.only);
  } catch {
    throw new InputError("The category request could not be read.");
  }
  // "type" re-reads a document as it is; "category" re-reads it as the reviewer's choice.
  const type = only?.type ? templates.get(only.type)?.type : categories.byKey(only?.category)?.types[0];
  if (!type || !Array.isArray(only.pages) || !only.pages.every(Number.isInteger)) throw new InputError("Unknown category or pages.");
  return { type, pages: only.pages };
}

async function stream(res, filename, buf, only) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");
  try {
    const { ocr, ...result } = await pipeline.process(filename, buf, (stage) => send({ stage }), { only });
    send({ result }); // the raw OCR text is not sent to the browser
  } catch (e) {
    console.error(e);
    send({ result: { filename, status: "error", code: "internal", message: "Something went wrong while processing this file.", documents: [] } });
  }
  res.end();
}

app.post("/api/analyze", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file was uploaded." });
  stream(res, Buffer.from(req.file.originalname, "latin1").toString("utf8"), req.file.buffer, reread(req.body));
});

app.post("/api/analyze-sample/:set/:name", upload.none(), (req, res) => {
  const p = samplePath(req.params.set, req.params.name);
  if (!p) return res.status(404).json({ error: "Sample not found." });
  stream(res, path.basename(p), fs.readFileSync(p), reread(req.body));
});

/** Recalculate from the analyses the browser holds. No AI calls. */
app.post("/api/evaluate", express.json({ limit: "40mb" }), (req, res, next) => {
  try {
    const { analyses, asOfDate, settings, reviews, manual, selection } = req.body || {};
    if (!Array.isArray(analyses) || analyses.some((a) => !a || typeof a.id !== "string" || !a.result)) {
      throw new InputError('Send "analyses" as a list.');
    }
    if (analyses.length > config.maxFiles) throw new InputError(`The limit is ${config.maxFiles} documents.`);
    res.set("Cache-Control", "no-store");
    res.json(evaluateDocuments(analyses, { asOfDate, settings, reviews, manual, selection }));
  } catch (e) {
    next(e);
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof InputError) return res.status(400).json({ error: err.message });
  if (err instanceof multer.MulterError) return res.status(413).json({ error: `The file is larger than the ${config.maxBytes / 1048576} MB limit.` });
  if (err.type === "entity.too.large") return res.status(413).json({ error: "This case is too large to evaluate in one request." });
  console.error(err);
  res.status(500).json({ error: "Unexpected server error." });
});

function start() {
  templates.all(); // fail fast on a bad template file
  return app.listen(config.port, config.host, () => {
    console.log(`\n  finQ Doc Processor  ->  http://localhost:${config.port}`);
    console.log(`  Azure OCR : ${config.azureReady ? "configured" : "NOT configured (AZURE_DI_ENDPOINT / AZURE_DI_KEY)"}`);
    console.log(`  OpenAI    : ${config.llmReady ? `ready (${config.llm.model})` : "NOT configured (OPENAI_API_KEY)"}\n`);
  });
}

if (require.main === module) start();

module.exports = { app, start };

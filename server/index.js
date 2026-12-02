"use strict";

const path = require("path");
const fs = require("fs");
const express = require("express");
const multer = require("multer");

const config = require("./lib/config");
const pipeline = require("./lib/pipeline");
const templates = require("./lib/templates");
const { ACCEPT } = require("./lib/filecheck");

const app = express();
app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "..", "public")));

// Memory only: the server keeps no copy of any document.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxBytes + 1024 * 1024 } });

/* ---------------------------- status & templates --------------------------- */

app.get("/api/status", (_req, res) => {
  res.json({
    azure: { ready: config.azureReady, host: config.azure.endpoint ? new URL(config.azure.endpoint).host : null },
    llm: { ready: config.llmReady, provider: "openai", model: config.llm.model },
    gate: { minConfidence: config.gate.minConfidence },
    maxMb: config.maxBytes / 1048576,
    accept: ACCEPT,
    templates: templates.all().map((t) => ({ type: t.type, label: t.label, group: t.group, fallback: t.fallback })),
    fixtures: listFixtures(),
  });
});

/* -------------------------------- fixtures -------------------------------- */

const FIXTURE_EXT = /\.(pdf|png|jpe?g|tiff?|bmp|heic|heif|docx|xlsx|pptx|html?|txt)$/i;

function listFixtures() {
  return config.fixtureDirs
    .map((s) => {
      let files = [];
      try {
        files = fs.readdirSync(s.dir).filter((f) => FIXTURE_EXT.test(f)).sort();
      } catch {
        /* folder not present on this machine */
      }
      return { id: s.id, label: s.label, files };
    })
    .filter((s) => s.files.length);
}

function fixturePath(set, name) {
  const s = config.fixtureDirs.find((x) => x.id === set);
  if (!s) return null;
  const safe = path.basename(name); // no path traversal
  const full = path.join(s.dir, safe);
  return fs.existsSync(full) && FIXTURE_EXT.test(safe) ? full : null;
}

app.get("/api/fixture/:set/:name", (req, res) => {
  const p = fixturePath(req.params.set, req.params.name);
  if (!p) return res.status(404).json({ error: "Fixture not found." });
  res.sendFile(p);
});

/* -------------------------------- analysis -------------------------------- */

/** Stream progress as newline-delimited JSON, then the final result. */
async function stream(res, filename, buf) {
  res.status(200);
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Accel-Buffering", "no");
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");

  try {
    const result = await pipeline.process(filename, buf, (stage) => send({ stage }));
    send({ result });
  } catch (e) {
    console.error(e);
    send({ result: { filename, status: "error", code: "internal", message: "Something went wrong while processing this file.", documents: [] } });
  }
  res.end();
}

app.post("/api/analyze", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file was uploaded." });
  const name = Buffer.from(req.file.originalname, "latin1").toString("utf8");
  stream(res, name, req.file.buffer);
});

app.post("/api/analyze-fixture/:set/:name", (req, res) => {
  const p = fixturePath(req.params.set, req.params.name);
  if (!p) return res.status(404).json({ error: "Fixture not found." });
  stream(res, path.basename(p), fs.readFileSync(p));
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === "LIMIT_FILE_SIZE" ? `The file is larger than the ${config.maxBytes / 1048576} MB limit.` : err.message;
    return res.status(413).json({ error: message });
  }
  console.error(err);
  res.status(500).json({ error: "Unexpected server error." });
});

/* --------------------------------- start ---------------------------------- */

templates.all(); // fail fast on a bad template file
app.listen(config.port, () => {
  console.log(`\n  Nuaig Doc Processor v2  ->  http://localhost:${config.port}`);
  console.log(`  Azure OCR : ${config.azureReady ? "configured" : "NOT configured (AZURE_DI_ENDPOINT / AZURE_DI_KEY)"}`);
  console.log(`  OpenAI    : ${config.llmReady ? `ready (${config.llm.model})` : "NOT configured (OPENAI_API_KEY)"}`);
  console.log(`  Templates : ${templates.all().length} loaded\n`);
});

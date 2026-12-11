"use strict";

/**
 * doc_intel_backend: documents in, one JSON out.
 *
 *   const { processDocuments } = require("doc_intel_backend");
 *   const result = await processDocuments([{ name: "statement.pdf", buffer }], { asOfDate: "2026-12-04" });
 *
 * No UI, no database, nothing written to disk.
 */

const config = require("./lib/config");
const pipeline = require("./lib/pipeline");
const { evaluateCase } = require("./lib/aggregate");
const { buildOutput } = require("./lib/output");
const { ACCEPT } = require("./lib/filecheck");
const { FIELDS, DEFAULT_SETTINGS } = require("./lib/fields");
const templates = require("./lib/templates");

const CONCURRENCY = 2; // Azure's free tier rate-limits hard

class InputError extends Error {}

function checkInput(documents) {
  if (!Array.isArray(documents) || !documents.length) throw new InputError("Provide at least one document.");
  if (documents.length > config.maxFiles) throw new InputError(`Too many documents: the limit is ${config.maxFiles} per request.`);
  const ids = new Set();
  return documents.map((d, i) => {
    if (!d || typeof d.name !== "string" || !Buffer.isBuffer(d.buffer)) {
      throw new InputError(`Document ${i + 1} needs a "name" (string) and a "buffer" (Buffer).`);
    }
    const id = String(d.id || `doc${i + 1}`);
    if (id.includes("#") || ids.has(id)) throw new InputError(`Document ids must be unique and must not contain "#" (problem: ${id}).`);
    ids.add(id);
    return { id, name: d.name, buffer: d.buffer };
  });
}

/** Step 1: read, classify, extract and validate each file. Costs Azure and OpenAI calls. */
async function analyzeDocuments(documents, { onProgress } = {}) {
  const input = checkInput(documents);
  const out = new Array(input.length);
  let next = 0;
  const worker = async () => {
    while (next < input.length) {
      const i = next++;
      const { id, name, buffer } = input[i];
      const report = (stage) => onProgress?.({ id, name, stage });
      let result;
      try {
        result = await pipeline.process(name, buffer, report);
      } catch (e) {
        result = { filename: name, status: "error", code: "internal", message: `Processing failed: ${e.message}`, documents: [] };
      }
      report("done");
      out[i] = { id, result };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, input.length) }, worker));
  return out;
}

/**
 * Step 2: apply the acceptance rules and combine into the final JSON. Free and
 * repeatable, so call it again after a review decision or a manual entry.
 *
 * @param {Array<{id: string, result: object}>} analyses from analyzeDocuments
 * @param {{asOfDate?: string, settings?: object, reviews?: object, manual?: object}} [options]
 */
function evaluateDocuments(analyses, options = {}) {
  if (!Array.isArray(analyses)) throw new InputError('"analyses" must be a list.');
  const evaluation = evaluateCase({
    case: { asOfDate: options.asOfDate, settings: options.settings },
    files: analyses,
    reviews: options.reviews,
    manual: options.manual,
    selection: options.selection,
  });
  return buildOutput(analyses, evaluation);
}

/**
 * Both steps.
 *
 * @param {Array<{name: string, buffer: Buffer, id?: string}>} documents
 * @param {object} [options] as evaluateDocuments, plus
 *   onProgress({id, name, stage}), includeAnalyses (keep step 1 results for re-evaluation),
 *   includeOcrText (keep the raw text inside those analyses; it is unredacted)
 */
async function processDocuments(documents, options = {}) {
  const analyses = await analyzeDocuments(documents, options);
  const output = evaluateDocuments(analyses, options);
  if (options.includeAnalyses) {
    output.analyses = options.includeOcrText
      ? analyses
      : analyses.map(({ id, result }) => {
          const { ocr, ...rest } = result;
          return { id, result: rest };
        });
  }
  return output;
}

function describe() {
  return {
    ready: { azure: config.azureReady, openai: config.llmReady },
    model: config.llm.model,
    limits: { maxMbPerFile: config.maxBytes / 1048576, maxPagesPerFile: config.maxPages, maxFiles: config.maxFiles },
    accept: ACCEPT,
    fields: FIELDS.map(({ key, label, proof }) => ({ key, label, proof })),
    defaultSettings: DEFAULT_SETTINGS,
    categories: require("./lib/categories").CATEGORIES.map(({ key, label }) => ({ key, label })),
    ageRules: require("./lib/doccheck").ageRules(),
    documentTypes: templates.all().map((t) => ({ type: t.type, label: t.label, feeds: t.feeds })),
  };
}

module.exports = { processDocuments, analyzeDocuments, evaluateDocuments, describe, InputError };

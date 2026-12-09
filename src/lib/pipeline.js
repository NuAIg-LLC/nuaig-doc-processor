"use strict";

/**
 * file check -> Azure OCR -> gate -> (template | default) extraction -> validation
 *
 * Statuses, per document and overall:
 *   ok            extracted
 *   not_financial the gate says it is not a financial document; buckets empty
 *   needs_review  low confidence or contradictory signals; buckets empty
 *   unreadable    nothing usable could be read
 *   rejected      refused before OCR (size, type, encrypted, corrupt)
 *   error         a service failed
 */

const config = require("./config");
const { checkFile } = require("./filecheck");
const { analyzeLayout, OcrError, MAX_PAGES } = require("./azure");
const { pdfPageCount } = require("./pdfinfo");
const { classify, decide, NON_FINANCIAL } = require("./classify");
const { extract, segmentText } = require("./extract");
const { validate } = require("./validate");
const templates = require("./templates");

const EMPTY_BUCKETS = () => ({
  accounts: [],
  liabilities: [],
  income_streams: [],
  expenses: [],
  transfers: [],
});

const clock = () => Number(process.hrtime.bigint() / 1000000n);

/** How well OCR read the pages of one document. Null when Azure gave no scores. */
function ocrScore(pages, wanted) {
  const mine = pages.filter((p) => wanted.includes(p.page) && typeof p.confidence === "number" && p.scored > 0);
  if (!mine.length) return null;
  const words = mine.reduce((a, p) => a + p.scored, 0);
  const average = mine.reduce((a, p) => a + p.confidence * p.scored, 0) / words;
  const low = mine.reduce((a, p) => a + (p.lowWords || 0), 0);
  const lowest = mine.reduce((a, p) => (p.confidence < a.confidence ? p : a));
  return {
    average: Math.round(average * 1000) / 1000,
    lowWordPercent: Math.round((low / words) * 1000) / 10,
    words,
    lowestPage: { page: lowest.page, confidence: Math.round(lowest.confidence * 1000) / 1000 },
    pages: mine.map((p) => ({ page: p.page, confidence: Math.round(p.confidence * 1000) / 1000 })),
  };
}

function overallStatus(docs) {
  if (docs.some((d) => d.status === "ok")) return "ok";
  if (docs.some((d) => d.status === "needs_review")) return "needs_review";
  if (docs.every((d) => d.status === "not_financial")) return "not_financial";
  if (docs.every((d) => d.status === "not_financial" || d.status === "not_relevant")) return "not_relevant";
  if (docs.every((d) => d.status === "unreadable")) return "unreadable";
  return "needs_review";
}

function refusal(status, code, message, extra = {}) {
  return { status, code, message, documents: [], ...extra };
}

/** `only` = { pages, type }: re-read just that document as the type a reviewer chose. */
async function process_(filename, buf, onStage = () => {}, { only } = {}) {
  const t0 = clock();
  const timings = {};

  /* 1. file checks */
  onStage("check");
  const fc = checkFile(filename, buf, config.maxBytes);
  if (!fc.ok) return { filename, ...refusal("rejected", fc.code, fc.message) };

  /* 2. OCR */
  onStage("ocr");
  let ocr;
  const tOcr = clock();
  try {
    // The real page count lets us notice when OCR returned fewer pages.
    const totalPages = fc.kind === "pdf" ? await pdfPageCount(buf) : null;
    ocr = await analyzeLayout(buf, fc.mime, { totalPages });
  } catch (e) {
    const code = e instanceof OcrError ? e.code : "ocr_failed";
    return { filename, kind: fc.label, notes: fc.notes, ...refusal("error", code, e.message) };
  }
  timings.ocr = clock() - tOcr;

  const base = {
    filename,
    kind: fc.label,
    notes: fc.notes,
    ocr: {
      pageCount: ocr.pageCount,
      analysedPages: ocr.pages.length,
      missingPages: ocr.missingPages || [],
      chars: ocr.content.length,
      tables: ocr.tables,
      text: ocr.content,
    },
    warnings: [],
  };

  // Pages Azure did not return. Never let a partial read pass as a full one.
  const missing = ocr.missingPages || [];
  let pageWarning = null;
  if (missing.length) {
    const list = missing.length > 6 ? `${missing.slice(0, 6).join(", ")} and ${missing.length - 6} more` : missing.join(", ");
    const capped = (ocr.totalPages || 0) > MAX_PAGES;
    pageWarning = {
      severity: "warn",
      path: "",
      code: "pages_not_analysed",
      message: capped
        ? `This file has ${ocr.totalPages} pages. Only the first ${MAX_PAGES} were analysed, so pages ${list} are not included.`
        : `Only ${ocr.pages.length} of ${ocr.totalPages} pages could be read. Page${missing.length > 1 ? "s" : ""} ${list} ${missing.length > 1 ? "are" : "is"} not included, so figures on ${missing.length > 1 ? "those pages" : "that page"} are missing from the result.`,
    };
    if (ocr.chunkErrors?.length) pageWarning.message += ` (Azure said: ${ocr.chunkErrors[0].slice(0, 200)})`;
    base.warnings.push(pageWarning);
  }

  /* blank / garbage page: no model call at all */
  if (ocr.content.replace(/\s+/g, "").length < config.gate.minChars) {
    const doc = {
      index: 0,
      pages: ocr.pages.map((p) => p.page),
      ocr: ocrScore(ocr.pages, ocr.pages.map((p) => p.page)),
      status: "unreadable",
      document_type: "unreadable",
      label: "Unreadable",
      message: "No readable text was found. The page may be blank or too faint to read.",
      data: EMPTY_BUCKETS(),
      issues: [],
    };
    return { ...base, status: "unreadable", documents: [doc], timings: { ...timings, total: clock() - t0 } };
  }

  const pages = ocr.pages.length ? ocr.pages : [{ page: 1, text: ocr.content }];

  /* 3. the gate */
  onStage("classify");
  const tCls = clock();
  let segments;
  try {
    segments = only
      ? [{ pages: pages.map((p) => p.page).filter((n) => only.pages.includes(n)), document_type: only.type, is_financial: true, confidence: 1, reason: "Category chosen by a reviewer.", evidence: [] }]
      : await classify(pages);
    if (only && !segments[0].pages.length) throw Object.assign(new Error("Those pages could not be read."), { code: "pages_not_found" });
  } catch (e) {
    return { ...base, ...refusal("error", e.code || "classify_failed", e.message), timings };
  }
  timings.classify = clock() - tCls;

  /* 4. extraction, per document in the file */
  onStage("extract");
  const tExt = clock();
  const documents = await Promise.all(
    segments.map(async (seg, index) => {
      const text = segmentText(pages, seg.pages);
      const gate = {
        confidence: seg.confidence,
        reason: seg.reason,
        evidence: seg.evidence,
        classified_as: seg.document_type,
        category: seg.category || null,
        summary: seg.summary || null,
      };
      const decision = decide(seg, text);

      if (decision.action !== "extract") {
        const status = decision.action;
        return {
          index,
          pages: seg.pages,
          status,
          document_type: seg.document_type,
          label: status === "not_relevant" ? templates.get(seg.document_type).label : status === "not_financial" ? "Not a financial document" : status === "unreadable" ? "Unreadable" : "Needs review",
          gate,
          message: decision.message,
          // Exactly what the ground truth asks for: nothing lands in any key.
          data: EMPTY_BUCKETS(),
          issues: [],
        };
      }

      const template = templates.get(seg.document_type) || templates.fallback();
      try {
        const { data, truncated } = await extract(template, text);
        onStage("validate");
        const v = validate(template, data, text);
        if (pageWarning) v.issues.unshift(pageWarning);
        if (truncated) {
          v.issues.unshift({ severity: "warn", path: "", code: "truncated", message: "This document was longer than the model can read in one pass. The end was not analysed." });
        }
        return {
          index,
          pages: seg.pages,
          status: "ok",
          document_type: template.type,
          label: template.label,
          group: template.group,
          used_default_template: template.fallback,
          gate,
          data: v.data,
          issues: v.issues,
          checked_values: v.checked,
        };
      } catch (e) {
        return {
          index,
          pages: seg.pages,
          status: "error",
          document_type: template.type,
          label: template.label,
          gate,
          message: e.message,
          data: EMPTY_BUCKETS(),
          issues: [],
        };
      }
    }),
  );
  timings.extract = clock() - tExt;
  timings.total = clock() - t0;
  for (const d of documents) d.ocr = ocrScore(pages, d.pages);

  const status = documents.some((d) => d.status === "error") && !documents.some((d) => d.status === "ok") ? "error" : overallStatus(documents);
  return { ...base, status, documents, timings };
}

module.exports = { process: process_, NON_FINANCIAL };

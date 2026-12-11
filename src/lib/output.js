"use strict";

const categories = require("./categories");

/**
 * Shapes the final JSON: qualification fields, and for every document its
 * extracted fields, decision, reasons and a short summary.
 *
 * The summary has two parts. "What it is" is written by the model while it
 * identifies the document. "Why it was accepted or rejected" is built here from
 * the rules that actually decided, so it can never disagree with the decision.
 */

const MAX_ABOUT_WORDS = 90;
const MAX_SUMMARY_WORDS = 150;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;

const DECISION_TEXT = {
  accepted: "Accepted",
  needs_review: "Held for review",
  rejected: "Rejected",
  not_relevant: "Not relevant",
  error: "Not processed",
};

function clip(text, words) {
  const parts = String(text || "").trim().split(/\s+/).filter(Boolean);
  return parts.length > words ? `${parts.slice(0, words).join(" ").replace(/[.,;:]$/, "")}…` : parts.join(" ");
}

const money = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function shown(field, value) {
  if (typeof value !== "number") return String(value).replace(/_/g, " ");
  return field.type === "money" ? money(value) : String(value);
}

/** The fields this document's figures actually counted toward. */
function contributions(docId, fields) {
  const out = [];
  for (const f of fields) {
    if (f.status === "manual") continue;
    const seen = new Set();
    for (const s of f.sources) {
      if (s.docId !== docId || !s.counted) continue;
      const entry = { field: f.key, label: f.label, amount: s.amount };
      const key = JSON.stringify(entry);
      if (!seen.has(key)) out.push(entry);
      seen.add(key);
    }
  }
  return out;
}

function decisionReason(decision, reasons, used, fields) {
  if (decision === "not_relevant") return "Invalid document.";
  if (decision === "supporting") return "Supporting document. It has no qualification figures.";
  if (decision === "accepted") {
    const approved = reasons[0] === "Approved by a reviewer.";
    const why = approved ? "approved by a reviewer." : "it is a relevant type, recent enough, and passed the figure checks.";
    if (!used.length) return `Accepted: ${why} None of its values were added to the final fields (for example, duplicates of another document).`;
    const list = used.slice(0, 5).map((u) => {
      const f = fields.find((x) => x.key === u.field);
      return `${u.label} (${shown(f, u.amount)})`;
    });
    // Home loans are stored as negative amounts: they are subtracted from the value.
    return `Accepted: ${why} Used for ${list.join(", ")}${used.length > 5 ? " and more" : ""}.${reasons.length && !approved ? ` Note: ${reasons[0]}` : ""}`;
  }
  const text = reasons.slice(0, 2).join(" ") || "No reason was recorded.";
  return `${DECISION_TEXT[decision] || decision}: ${text}`;
}

function redact(value) {
  if (typeof value === "string") return value.replace(SSN, "[redacted SSN]");
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
  return value;
}

function buildOutput(analyses, evaluation) {
  const raw = new Map();
  for (const { id, result } of analyses) {
    const parts = result.documents?.length ? result.documents : [{ index: 0, status: result.status === "rejected" ? "rejected" : "error", message: result.message }];
    for (const d of parts) raw.set(`${id}#${d.index ?? 0}`, { result, doc: d });
  }

  const documents = evaluation.documents.map((d) => {
    const { result, doc } = raw.get(d.id);
    // A service failure says nothing about the document, so it is not a rejection.
    const decision = doc.status === "error" ? "error" : d.verdict;
    const used = contributions(d.id, evaluation.fields);
    const about = clip(doc.gate?.summary, MAX_ABOUT_WORDS);
    // The reviewer's choice first, then the AI's, then the one implied by the type.
    const category = categories.byKey(doc.reviewerCategory) || categories.byKey(doc.gate?.category) || categories.ofType(doc.document_type);
    const supporting = decision === "not_relevant" && category.key === "power_of_attorney";
    const reason = decisionReason(supporting ? "supporting" : decision, d.reasons, used, evaluation.fields);
    return {
      id: d.id,
      filename: d.filename,
      pages: d.pages,
      category: category.key,
      categoryLabel: category.label,
      categorySetByReviewer: Boolean(doc.reviewerCategory),
      customAgeLimitDays: doc.maxAgeDays || null,
      figureEdits: doc.figureEdits || null, // values a reviewer corrected
      documentType: doc.document_type || null,
      documentLabel: doc.label || d.label || null,
      confidence: doc.gate?.confidence ?? null,
      ocr: doc.ocr || null, // how well OCR read the pages: average, lowest page, low-scored words
      decision,
      reasons: d.reasons,
      checks: d.checks,
      documentDate: d.date,
      summary: clip([about, reason].filter(Boolean).join(" "), MAX_SUMMARY_WORDS),
      contributedTo: used,
      extractedFields: doc.status === "ok" ? doc.data : null,
      issues: doc.issues || [],
      warnings: (result.warnings || []).map((w) => w.message),
    };
  });

  const qualificationFields = Object.fromEntries(
    evaluation.fields.map((f) => [f.key, {
      label: f.label,
      value: f.value,
      status: f.status,
      notes: f.notes,
      sources: f.sources.map((s) => ({ documentId: s.docId, filename: s.filename, amount: s.amount, net: s.net ?? null, kind: s.kind || null, counted: s.counted, note: s.note, ref: s.ref, edited: s.edited, originalAmount: s.original })),
    }]),
  );

  const count = (v) => documents.filter((d) => d.decision === v).length;
  return redact({
    schemaVersion: "1.0",
    generatedAt: new Date().toISOString(),
    asOfDate: evaluation.case.asOfDate,
    settings: evaluation.case.settings,
    overview: {
      documents: documents.length,
      accepted: count("accepted"),
      needsReview: count("needs_review"),
      rejected: count("rejected"),
      notRelevant: count("not_relevant"),
      errors: count("error"),
    },
    qualification: {
      ready: evaluation.profile.ready && !count("error"),
      unresolved: evaluation.profile.unresolved,
      fields: qualificationFields,
      // Money in cents; null unless the field is confirmed or manually entered.
      formValues: evaluation.profile.values,
    },
    documents,
  });
}

module.exports = { buildOutput, clip };

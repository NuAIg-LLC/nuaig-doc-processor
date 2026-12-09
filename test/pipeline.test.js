"use strict";

/**
 * End-to-end pipeline tests with Azure OCR and the language model stubbed.
 * They prove the wiring: what reaches extraction, and what never does.
 */

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const lib = (n) => require.resolve(path.join(__dirname, "..", "src", "lib", n));

let scenario = null;
const calls = { classify: 0, extract: [] };

// stub Azure
require.cache[lib("azure.js")] = {
  id: lib("azure.js"), filename: lib("azure.js"), loaded: true,
  exports: {
    OcrError: class extends Error {},
    MAX_PAGES: 30,
    analyzeLayout: async () => scenario.ocr,
  },
};

// stub the model
function emptyFrom(schema) {
  if (schema.type === "array") return [];
  if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, emptyFrom(s)]));
  return null;
}
require.cache[lib("llm.js")] = {
  id: lib("llm.js"), filename: lib("llm.js"), loaded: true,
  exports: {
    LlmError: class extends Error {},
    callJson: async ({ name, schema }) => {
      if (name === "classify_documents") {
        calls.classify++;
        return { documents: scenario.segments };
      }
      calls.extract.push(name);
      const data = emptyFrom(schema);
      return (scenario.extract || ((d) => d))(data, name);
    },
  },
};

const config = require("../src/lib/config");
config.llmReady = true;
config.azureReady = true;
const pipeline = require("../src/lib/pipeline");
// These tests exercise extraction mechanics with vendor paperwork, so mark it relevant here.
const templates = require("../src/lib/templates");
for (const type of ["invoice", "purchase_order"]) templates.get(type).feeds = ["liquidAssets"];

// a minimal valid PDF so the file checks pass
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\nstartxref\n9\n%%EOF\n");

const page = (n, text) => ({ page: n, text, words: text.split(/\s+/).length });
const ocrOf = (pages) => ({ content: pages.map((p) => p.text).join("\n"), pages, pageCount: pages.length, tables: 0 });
const seg = (o) => ({ pages: [1], document_type: "invoice", is_financial: true, confidence: 0.95, reason: "r", evidence: [], ...o });
const BUCKETS = ["accounts", "liabilities", "income_streams", "expenses", "transfers"];

function reset() {
  calls.classify = 0;
  calls.extract = [];
}

test("non-financial checklist: refused, five empty buckets, extraction never runs", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Facility walkthrough checklist. Room 412 and Room 214. Inspect at 9:00 AM. Milwaukee WI 53045. 2,400 sq ft.")]),
    segments: [seg({ document_type: "non_financial", is_financial: false, confidence: 0.97, reason: "A facility checklist." })],
  };
  const r = await pipeline.process("L15.pdf", PDF);
  assert.strictEqual(r.status, "not_financial");
  const d = r.documents[0];
  assert.strictEqual(d.status, "not_financial");
  for (const b of BUCKETS) assert.deepStrictEqual(d.data[b], [], b);
  assert.deepStrictEqual(Object.keys(d.data).sort(), [...BUCKETS].sort());
  assert.deepStrictEqual(calls.extract, []);
});

test("low confidence: sent to review, extraction never runs", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Some letter mentioning $50 in passing.")]),
    segments: [seg({ document_type: "unknown_financial", confidence: 0.35 })],
  };
  const r = await pipeline.process("x.pdf", PDF);
  assert.strictEqual(r.status, "needs_review");
  for (const b of BUCKETS) assert.deepStrictEqual(r.documents[0].data[b], []);
  assert.deepStrictEqual(calls.extract, []);
});

test("model says financial but the text has no money: review, no extraction", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Room 412. Ward B. Visiting hours 9:00 to 5:00. ZIP 53045.")]),
    segments: [seg({ document_type: "bank_statement", confidence: 0.9 })],
  };
  const r = await pipeline.process("x.pdf", PDF);
  assert.strictEqual(r.status, "needs_review");
  assert.deepStrictEqual(calls.extract, []);
});

test("blank page: unreadable, no model call at all", async () => {
  reset();
  scenario = { ocr: ocrOf([page(1, "   ")]), segments: [] };
  const r = await pipeline.process("blank.pdf", PDF);
  assert.strictEqual(r.status, "unreadable");
  assert.strictEqual(calls.classify, 0);
  assert.deepStrictEqual(calls.extract, []);
});

test("financial invoice: extracted with the invoice template and validated", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Invoice INV-1\nWidget 2 x 10.00 = 20.00\nSubtotal 20.00\nTax 1.10\nTotal $21.10")]),
    segments: [seg()],
    extract: (d) => ({ ...d, invoice_number: "INV-1", subtotal: 20, tax: 1.1, total: 21.1, line_items: [{ sku: null, description: "Widget", quantity: 2, uom: null, unit_price: 10, amount: 20 }] }),
  };
  const r = await pipeline.process("inv.pdf", PDF);
  assert.strictEqual(r.status, "ok");
  const d = r.documents[0];
  assert.strictEqual(d.document_type, "invoice");
  assert.deepStrictEqual(calls.extract, ["extract_invoice"]);
  assert.strictEqual(d.data.total, 21.1);
  assert.deepStrictEqual(d.issues, []);
});

test("invented amount is flagged, not silently accepted", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Invoice INV-1\nSubtotal 20.00\nTotal $20.00")]),
    segments: [seg()],
    extract: (d) => ({ ...d, subtotal: 20, total: 777.77 }),
  };
  const r = await pipeline.process("inv.pdf", PDF);
  assert.ok(r.documents[0].issues.some((i) => i.code === "not_in_document" && i.path === "total"));
});

test("unknown financial type falls back to the default template", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Statement of fees. Annual fee $120.00")]),
    segments: [seg({ document_type: "unknown_financial", confidence: 0.8 })],
    extract: (d) => ({ ...d, key_amounts: [{ label: "Annual fee", amount: 120, currency: "USD", meaning: "fee" }] }),
  };
  const r = await pipeline.process("x.pdf", PDF);
  assert.strictEqual(r.documents[0].used_default_template, true);
  assert.deepStrictEqual(calls.extract, ["extract_unknown_financial"]);
});

test("bundle: each document is classified and extracted on its own pages", async () => {
  reset();
  scenario = {
    ocr: ocrOf([
      page(1, "Invoice INV-2026-10391 Total $500.00"),
      page(2, "Purchase Order 4500-88213 Total $1,200.00"),
      page(3, "Office parking rules. Level 3, space 214, open 7:00 AM."),
    ]),
    segments: [
      seg({ pages: [1], document_type: "invoice" }),
      seg({ pages: [2], document_type: "purchase_order" }),
      seg({ pages: [3], document_type: "non_financial", is_financial: false }),
    ],
    extract: (d) => d,
  };
  const r = await pipeline.process("bundle.pdf", PDF);
  assert.strictEqual(r.documents.length, 3);
  assert.deepStrictEqual(r.documents.map((d) => d.status), ["ok", "ok", "not_financial"]);
  assert.deepStrictEqual(calls.extract.sort(), ["extract_invoice", "extract_purchase_order"]);
  assert.strictEqual(r.status, "ok");
});

test("pages the model forgot to classify go to review, not silently dropped", async () => {
  reset();
  scenario = {
    ocr: ocrOf([page(1, "Invoice Total $10.00"), page(2, "Receipt Total $5.00")]),
    segments: [seg({ pages: [1] })],
  };
  const r = await pipeline.process("x.pdf", PDF);
  const covered = r.documents.flatMap((d) => d.pages).sort();
  assert.deepStrictEqual(covered, [1, 2]);
  assert.notStrictEqual(r.documents.find((d) => d.pages.includes(2)).status, "ok");
});

test("pages OCR could not read: warned on the result and on every extracted document", async () => {
  reset();
  const ocr = ocrOf([page(1, "Invoice Total $10.00"), page(2, "Receipt Total $5.00")]);
  scenario = {
    ocr: { ...ocr, pageCount: 4, totalPages: 4, missingPages: [3, 4] },
    segments: [seg({ pages: [1, 2] })],
  };
  const r = await pipeline.process("long.pdf", PDF);
  assert.ok(r.warnings.some((w) => w.code === "pages_not_analysed" && /2 of 4/.test(w.message) && /3, 4/.test(w.message)));
  assert.ok(r.documents[0].issues.some((i) => i.code === "pages_not_analysed"));
  assert.strictEqual(r.ocr.analysedPages, 2);
  assert.deepStrictEqual(r.ocr.missingPages, [3, 4]);
});

test("complete reads carry no page warning", async () => {
  reset();
  scenario = { ocr: ocrOf([page(1, "Invoice Total $10.00")]), segments: [seg()] };
  const r = await pipeline.process("one.pdf", PDF);
  assert.deepStrictEqual(r.warnings, []);
});

test("rejected files never reach OCR", async () => {
  reset();
  scenario = { ocr: null, segments: [] }; // would throw if OCR were called
  const r = await pipeline.process("notes.txt", Buffer.from("Invoice $5"));
  assert.strictEqual(r.status, "rejected");
  assert.strictEqual(r.code, "unsupported_type");
});

test("each document gets an OCR score from the pages it covers", async () => {
  reset();
  const scored = (n, text, confidence, scoredWords, lowWords) => ({ ...page(n, text), confidence, scored: scoredWords, lowWords });
  scenario = {
    ocr: ocrOf([scored(1, "Invoice Total $10.00", 0.98, 100, 2), scored(2, "Receipt Total $5.00", 0.86, 100, 30)]),
    segments: [seg({ pages: [1] }), seg({ pages: [2] })],
    extract: (d) => d,
  };
  const r = await pipeline.process("two.pdf", PDF);
  assert.strictEqual(r.documents[0].ocr.average, 0.98);
  assert.strictEqual(r.documents[0].ocr.lowWordPercent, 2);
  assert.strictEqual(r.documents[1].ocr.average, 0.86);
  assert.deepStrictEqual(r.documents[1].ocr.lowestPage, { page: 2, confidence: 0.86 });
});

test("no OCR score when the service gave none", async () => {
  reset();
  scenario = { ocr: ocrOf([page(1, "Invoice Total $10.00")]), segments: [seg()], extract: (d) => d };
  const r = await pipeline.process("one.pdf", PDF);
  assert.strictEqual(r.documents[0].ocr, null);
});

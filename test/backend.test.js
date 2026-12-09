"use strict";

// These tests call the API directly, without signing in.
process.env.APP_USERNAME = "";
process.env.APP_PASSWORD = "";

/** The public function and the HTTP routes, with Azure OCR and the model stubbed. */

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const lib = (n) => require.resolve(path.join(__dirname, "..", "src", "lib", n));
const stub = (name, exports) => (require.cache[lib(name)] = { id: lib(name), filename: lib(name), loaded: true, exports });

let text = "";
let segment = null;
let fill = (d) => d;

stub("azure.js", {
  OcrError: class extends Error {},
  MAX_PAGES: 100,
  analyzeLayout: async () => ({ content: text, pages: [{ page: 1, text, words: 9 }], pageCount: 1, tables: 0 }),
});
const empty = (s) => (s.type === "array" ? [] : s.type === "object" ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, empty(v)])) : null);
stub("llm.js", {
  LlmError: class extends Error {},
  callJson: async ({ name, schema }) => {
    if (name === "classify_documents") {
      assert.ok(schema.properties.documents.items.required.includes("summary"));
      return { documents: [segment] };
    }
    return fill(empty(schema));
  },
});

const config = require("../src/lib/config");
config.llmReady = true;
config.azureReady = true;
const { processDocuments, evaluateDocuments, InputError } = require("../src");
const { app } = require("../src/web");

const PDF = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\nstartxref\n9\n%%EOF\n");
const seg = (o) => ({ pages: [1], document_type: "pension_statement", is_financial: true, confidence: 0.95, reason: "r", evidence: [], summary: "A pension statement showing a monthly payment. SSN 123-45-6789.", ...o });

function pensionScenario() {
  text = "Pension statement. Monthly pension $1,388.15";
  segment = seg();
  fill = (d) => ({ ...d, income_streams: [{ ...empty({ type: "object", properties: {} }), source: "Teachers Pension", monthly_amount: 1388.15 }], evidence_meta: { ...d.evidence_meta, issue_date: "2026-11-01" } });
}

test("documents in, final JSON out, with a summary per document", async () => {
  pensionScenario();
  const r = await processDocuments([{ name: "pension.pdf", buffer: PDF }, { name: "notes.txt", buffer: Buffer.from("x") }], { asOfDate: "2026-12-04" });
  assert.strictEqual(r.qualification.fields.monthlyIncome.value, 1388.15);
  assert.strictEqual(r.qualification.formValues.monthlyIncomeCents, 138815);
  assert.strictEqual(r.qualification.formValues.liquidAssetsCents, null);
  assert.strictEqual(r.qualification.ready, false);
  assert.deepStrictEqual(r.documents.map((d) => d.decision), ["accepted", "rejected"]);
  const [ok, bad] = r.documents;
  assert.match(ok.summary, /^A pension statement.*Accepted: .*Monthly income \(\$1,388\.15\)/);
  assert.ok(!ok.summary.includes("123-45-6789"));
  assert.ok(ok.extractedFields.income_streams.length);
  assert.match(bad.summary, /^Rejected: \.txt files are not supported/);
  assert.strictEqual(bad.extractedFields, null);
  for (const d of r.documents) assert.ok(d.summary.split(/\s+/).length <= 150);
  assert.strictEqual(r.analyses, undefined);
});

test("an irrelevant document gets its own summary and reason", async () => {
  text = "Invoice INV-100 from a supplier. Total due $20.00";
  segment = seg({ document_type: "invoice", summary: "A vendor invoice for supplies." });
  const r = await processDocuments([{ name: "inv.pdf", buffer: PDF }]);
  assert.strictEqual(r.documents[0].decision, "not_relevant");
  assert.strictEqual(r.documents[0].summary, "A vendor invoice for supplies. Invalid document.");
});

test("long model summaries are clipped", async () => {
  pensionScenario();
  segment = seg({ summary: "word ".repeat(500) });
  const r = await processDocuments([{ name: "p.pdf", buffer: PDF }], { asOfDate: "2026-12-04" });
  assert.ok(r.documents[0].summary.split(/\s+/).length <= 150);
  assert.match(r.documents[0].summary, /Accepted/);
});

test("analyses can be re-evaluated without reprocessing, and omit OCR text by default", async () => {
  pensionScenario();
  const first = await processDocuments([{ id: "a", name: "p.pdf", buffer: PDF }], { asOfDate: "2026-12-04", includeAnalyses: true });
  assert.strictEqual(first.analyses[0].result.ocr, undefined);
  const again = evaluateDocuments(first.analyses, { asOfDate: "2026-12-04", reviews: { "a#0": "exclude" } });
  assert.strictEqual(again.documents[0].decision, "rejected");
  assert.strictEqual(again.qualification.fields.monthlyIncome.value, null);
});

test("bad input is refused", async () => {
  await assert.rejects(processDocuments([]), InputError);
  await assert.rejects(processDocuments([{ name: "a.pdf" }]), InputError);
  await assert.rejects(processDocuments([{ id: "x", name: "a.pdf", buffer: PDF }, { id: "x", name: "b.pdf", buffer: PDF }]), InputError);
});

test("web: a reviewer's category re-reads that document without the gate", async () => {
  pensionScenario();
  segment = null; // the gate must not be asked
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${server.address().port}/api/analyze`;
  const send = async (only) => {
    const form = new FormData();
    form.append("file", new Blob([PDF]), "pension.pdf");
    form.append("only", JSON.stringify(only));
    return fetch(url, { method: "POST", body: form });
  };
  try {
    const read = async (category) => JSON.parse((await (await send({ category, pages: [1] })).text()).trim().split("\n").at(-1)).result;
    const result = await read("benefit_letter");
    assert.strictEqual(result.documents[0].document_type, "benefit_letter");
    const out = evaluateDocuments([{ id: "f1", result }], { asOfDate: "2026-12-04" });
    assert.strictEqual(out.documents[0].category, "benefit_letter");
    const poa = evaluateDocuments([{ id: "f1", result: await read("power_of_attorney") }], { asOfDate: "2026-12-04" });
    assert.match(poa.documents[0].summary, /Supporting document/);
    assert.strictEqual((await send({ category: "nope", pages: [1] })).status, 400);
  } finally {
    server.close();
  }
});

test("the AI's category is shown, guides unknown documents, and a mismatch needs attention", async () => {
  pensionScenario();
  segment = seg({ document_type: "unknown_financial", category: "benefit_letter" });
  const guided = await processDocuments([{ name: "a.pdf", buffer: PDF }], { asOfDate: "2026-12-04" });
  assert.strictEqual(guided.documents[0].documentType, "benefit_letter");
  assert.strictEqual(guided.documents[0].category, "benefit_letter");
  assert.strictEqual(guided.documents[0].decision, "accepted");
  segment = seg({ category: "bank_statement" }); // type says pension
  const mixed = await processDocuments([{ name: "b.pdf", buffer: PDF }], { asOfDate: "2026-12-04" });
  assert.strictEqual(mixed.documents[0].decision, "needs_review");
  assert.ok(mixed.documents[0].reasons.includes("Please check the category."));
});

test("a reviewer's age limit replaces the standard rule for that document", async () => {
  pensionScenario();
  const r = await processDocuments([{ name: "a.pdf", buffer: PDF }], { asOfDate: "2026-12-04", includeAnalyses: true });
  assert.strictEqual(r.documents[0].decision, "accepted");
  r.analyses[0].result.documents[0].maxAgeDays = 10;
  const strict = evaluateDocuments(r.analyses, { asOfDate: "2026-12-04" });
  assert.strictEqual(strict.documents[0].decision, "rejected");
  assert.strictEqual(strict.documents[0].customAgeLimitDays, 10);
});

test("a reviewer's correction changes the total and keeps what was read", async () => {
  pensionScenario();
  const r = await processDocuments([{ name: "a.pdf", buffer: PDF }], { asOfDate: "2026-12-04", includeAnalyses: true });
  const [source] = r.qualification.fields.monthlyIncome.sources;
  assert.strictEqual(source.ref, "income.0");
  const doc = r.analyses[0].result.documents[0];
  doc.figureEdits = { "income.0": 1500 };
  const out = evaluateDocuments(r.analyses, { asOfDate: "2026-12-04" });
  assert.strictEqual(out.qualification.fields.monthlyIncome.value, 1500);
  assert.strictEqual(out.qualification.formValues.monthlyIncomeCents, 150000);
  const [after] = out.qualification.fields.monthlyIncome.sources;
  assert.deepStrictEqual([after.edited, after.originalAmount], [true, 1388.15]);
  doc.figureEdits = { "income.0": -5 }; // invalid corrections are ignored
  assert.strictEqual(evaluateDocuments(r.analyses, { asOfDate: "2026-12-04" }).qualification.fields.monthlyIncome.value, 1388.15);
});

test("age rule table covers every validated type once", () => {
  const rules = require("../src/lib/doccheck").ageRules();
  assert.deepStrictEqual(rules.map((r) => r.types.length), [4, 10, 2, 2, 2, 1]);
});

test("categories: 13, and every preferred type has a template", () => {
  const { CATEGORIES, ofType } = require("../src/lib/categories");
  const templates = require("../src/lib/templates");
  assert.strictEqual(CATEGORIES.length, 13);
  for (const c of CATEGORIES) for (const t of c.types) assert.ok(templates.get(t), t);
  assert.strictEqual(ofType("invoice").key, "other");
});

test("web: a file is streamed, then evaluated, and raw OCR text stays on the server", async () => {
  pensionScenario();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const form = new FormData();
    form.append("file", new Blob([PDF]), "pension.pdf");
    const lines = (await (await fetch(`${base}/api/analyze`, { method: "POST", body: form })).text()).trim().split("\n").map(JSON.parse);
    const { result } = lines.at(-1);
    assert.strictEqual(result.ocr, undefined);
    const post = (body) => fetch(`${base}/api/evaluate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const out = await (await post({ analyses: [{ id: "f1", result }], asOfDate: "2026-12-04" })).json();
    assert.strictEqual(out.documents[0].decision, "accepted");
    assert.strictEqual(out.qualification.fields.monthlyIncome.value, 1388.15);
    assert.strictEqual((await post({})).status, 400);
    assert.strictEqual((await fetch(`${base}/`)).status, 200);
  } finally {
    server.close();
  }
});

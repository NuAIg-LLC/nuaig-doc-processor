"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const { checkFile } = require("../src/lib/filecheck");
const { validate, indexNumbers } = require("../src/lib/validate");
const { decide, hasMoneySignals } = require("../src/lib/classify");
const templates = require("../src/lib/templates");
// The gate-mechanics tests below use vendor paperwork; relevance has its own test.
for (const type of ["invoice", "w9"]) templates.get(type).feeds = ["liquidAssets"];

const MAX = 4.5 * 1024 * 1024;
const FIX = path.join(__dirname, "..", "..", "Test Docs", "test_docs");
const fixture = (n) => path.join(FIX, n);
const haveFixtures = fs.existsSync(fixture("20_NEG_not_a_document.txt"));

/* ----------------------------- templates ----------------------------- */

test("templates load, one fallback, strict schemas", () => {
  const all = templates.all();
  assert.ok(all.length >= 20);
  assert.strictEqual(all.filter((t) => t.fallback).length, 1);
  for (const t of all) {
    assert.deepStrictEqual(t.schema.required, Object.keys(t.schema.properties), t.type);
    assert.strictEqual(t.schema.additionalProperties, false, t.type);
    // every template gets the shared tail
    for (const k of ["additional_fields", "conflicts", "extraction_notes"]) assert.ok(t.schema.properties[k], `${t.type}.${k}`);
  }
});

/* ----------------------------- file checks ----------------------------- */

test("empty file is rejected", () => {
  assert.strictEqual(checkFile("a.pdf", Buffer.alloc(0), MAX).code, "empty_file");
});

test("oversize file is rejected with the limit named", () => {
  const r = checkFile("a.pdf", Buffer.alloc(MAX + 1), MAX);
  assert.strictEqual(r.code, "too_large");
  assert.match(r.message, /4\.5 MB/);
});

test(".txt is unsupported", () => {
  assert.strictEqual(checkFile("n.txt", Buffer.from("Invoice total $5"), MAX).code, "unsupported_type");
});

test("unknown bytes are unsupported", () => {
  assert.strictEqual(checkFile("n.pdf", Buffer.from("hello world, not a pdf"), MAX).code, "unsupported_type");
});

test("encrypted PDF is detected", () => {
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj<</Encrypt 2 0 R>>endobj\nstartxref\n0\n%%EOF\n");
  assert.strictEqual(checkFile("e.pdf", pdf, MAX).code, "encrypted");
});

test("truncated PDF is detected", () => {
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\n" + "x".repeat(500));
  assert.strictEqual(checkFile("c.pdf", pdf, MAX).code, "corrupt");
});

test("valid PDF passes", () => {
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj\nstartxref\n9\n%%EOF\n");
  const r = checkFile("ok.pdf", pdf, MAX);
  assert.ok(r.ok);
  assert.strictEqual(r.kind, "pdf");
});

test("JPEG named .pdf is processed as JPEG, with a note", () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
  const r = checkFile("receipt.pdf", jpg, MAX);
  assert.ok(r.ok);
  assert.strictEqual(r.kind, "jpg");
  assert.strictEqual(r.notes.length, 1);
});

test("real negative fixtures", { skip: !haveFixtures }, () => {
  const run = (n) => checkFile(n, fs.readFileSync(fixture(n)), MAX);
  assert.strictEqual(run("20_NEG_not_a_document.txt").code, "unsupported_type");
  assert.strictEqual(run("19_NEG_password_protected.pdf").code, "encrypted");
  assert.strictEqual(run("18_NEG_corrupt_truncated.pdf").code, "corrupt");
  const mism = run("21_NEG_renamed_jpg_as_pdf.pdf");
  assert.ok(mism.ok && mism.kind === "jpg");
  assert.ok(run("01_invoice_digital_clean.pdf").ok);
});

/* ------------------------------- the gate ------------------------------- */

const seg = (o) => ({ document_type: "invoice", is_financial: true, confidence: 0.95, pages: [1], reason: "", evidence: [], ...o });

test("non-financial -> refused, no extraction", () => {
  assert.strictEqual(decide(seg({ document_type: "non_financial", is_financial: false }), "Room 412 at 9:00").action, "not_financial");
  // an unrecognised type with is_financial=false is refused too
  assert.strictEqual(decide(seg({ document_type: "something_else", is_financial: false }), "x").action, "not_financial");
});

test("a recognised type outranks a contradictory is_financial=false (the W-9 case)", () => {
  const r = decide(seg({ document_type: "w9", is_financial: false }), "Name Daniel Okafor, EIN present, signed");
  assert.strictEqual(r.action, "extract");
});

test("...but an explicit non_financial label is always refused", () => {
  assert.strictEqual(decide(seg({ document_type: "non_financial", is_financial: true }), "Total $5.00").action, "not_financial");
});

test("low confidence -> review, no extraction", () => {
  assert.strictEqual(decide(seg({ confidence: 0.4 }), "Total $10.00").action, "needs_review");
});

test("financial label but no money anywhere -> review", () => {
  assert.strictEqual(decide(seg(), "Room 412, ZIP 53045, meet at 9:00 AM").action, "needs_review");
});

test("money-free types (W-9) are not penalised", () => {
  assert.strictEqual(decide(seg({ document_type: "w9" }), "Name Daniel Okafor, EIN present, signed").action, "extract");
});

test("confident financial document extracts", () => {
  assert.strictEqual(decide(seg(), "Total due $1,535.13").action, "extract");
});

test("unreadable is not extracted", () => {
  assert.strictEqual(decide(seg({ document_type: "unreadable" }), "###").action, "unreadable");
});

test("money signal heuristic", () => {
  for (const s of ["$12.50", "1,535.13", "balance 4596.40", "USD"]) assert.ok(hasMoneySignals(s), s);
  for (const s of ["Room 412", "ZIP 53045", "9:00 AM", "Call (414) 555-0132"]) assert.ok(!hasMoneySignals(s), s);
});

/* ------------------------------ validation ------------------------------ */

const invoice = templates.get("invoice");
const base = () => ({
  invoice_number: "A1",
  line_items: [{ sku: "X", description: "d", quantity: 2, uom: null, unit_price: 10, amount: 20 }],
  subtotal: 20,
  tax: 1.1,
  tax_rate: 0.055,
  total: 21.1,
  additional_fields: [],
  conflicts: [],
  extraction_notes: null,
});
const TEXT = "Hose 2 10.00 20.00 Subtotal 20.00 Tax 1.10 Total $21.10";

test("clean invoice passes with every amount verified", () => {
  const r = validate(invoice, base(), TEXT);
  assert.deepStrictEqual(r.issues.filter((i) => i.code !== "empty_result"), []);
  assert.ok(r.checked >= 5);
});

test("a number not in the document is flagged", () => {
  const d = base();
  d.total = 99.99;
  const r = validate(invoice, d, TEXT);
  assert.ok(r.issues.some((i) => i.code === "not_in_document" && i.path === "total"));
});

test("totals that do not add up are flagged", () => {
  const d = base();
  d.total = 25;
  const r = validate(invoice, d, TEXT + " 25.00");
  assert.ok(r.issues.some((i) => i.code === "total_mismatch"));
});

test("subtotal that disagrees with line items is flagged", () => {
  const d = base();
  d.subtotal = 30;
  const r = validate(invoice, d, TEXT + " 30.00");
  assert.ok(r.issues.some((i) => i.code === "subtotal_mismatch"));
});

test("a ZIP code used as money is flagged", () => {
  const d = base();
  d.total = 53045;
  d.subtotal = null;
  d.line_items = [];
  const r = validate(invoice, d, "Milwaukee, WI 53045  Total $21.10");
  assert.ok(r.issues.some((i) => i.code === "not_money_like" && i.path === "total"));
});

test("European number format is understood", () => {
  const { all } = indexNumbers("Total 1.234,56 MXN");
  assert.ok(all.has(123456));
});

test("SSN-shaped strings are redacted", () => {
  const d = base();
  d.invoice_number = "123-45-6789";
  const r = validate(invoice, d, TEXT);
  assert.strictEqual(r.data.invoice_number, "[redacted SSN]");
  assert.ok(r.issues.some((i) => i.code === "pii_redacted"));
});

test("annual -> monthly conversion is not flagged as invented", () => {
  const t = templates.get("pension_statement");
  const d = {
    income_streams: [{ source: "Pension", annual_amount: 16657.8, monthly_amount: 1388.15, converted_from_annual: true }],
    additional_fields: [],
    conflicts: [],
    extraction_notes: null,
  };
  const r = validate(t, d, "Your annual benefit is $16,657.80 per year.");
  assert.deepStrictEqual(r.issues.filter((i) => i.code === "not_in_document"), []);
});

test("running balance break is found in a bank statement", () => {
  const t = templates.get("bank_statement");
  const d = {
    transactions: [
      { date: "09/01", description: "a", debit: 100, credit: null, balance: 900 },
      { date: "09/02", description: "b", debit: 50, credit: null, balance: 800 }, // should be 850
    ],
    total_debits: 150,
    additional_fields: [],
    conflicts: [],
    extraction_notes: null,
  };
  const r = validate(t, d, "100.00 900.00 50.00 800.00 150.00");
  assert.ok(r.issues.some((i) => i.code === "running_balance"));
});

test("transaction_count is computed from the list, not trusted from the model", () => {
  const t = templates.get("bank_statement");
  const rows = Array.from({ length: 5 }, (_, i) => ({ date: "09/0" + (i + 1), description: "x", debit: 1, credit: null, balance: 100 - i - 1 }));
  const d = { transactions: rows, transaction_count: 3, additional_fields: [], conflicts: [], extraction_notes: null };
  const r = validate(t, d, "1.00 99.00 98.00 97.00 96.00 95.00");
  assert.strictEqual(r.data.transaction_count, 5);
  assert.ok(!r.issues.some((i) => i.code === "count_mismatch"));
});

test("empty extraction is reported", () => {
  const d = base();
  for (const k of ["invoice_number", "subtotal", "tax", "tax_rate", "total"]) d[k] = null;
  d.line_items = [];
  assert.ok(validate(invoice, d, TEXT).issues.some((i) => i.code === "empty_result"));
});

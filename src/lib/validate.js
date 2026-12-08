"use strict";

/**
 * Post-extraction checks. None of these change a number. They find the ones
 * that should not be trusted and say why, so a reviewer looks at them first:
 *
 *   1. evidence      every money value must exist in the OCR text
 *   2. money-looking a value that only appears as a bare integer (a ZIP code,
 *                    a room number) is flagged as probably not money
 *   3. arithmetic    line items, totals and running balances must add up
 *   4. PII           SSN-shaped strings are redacted from the output
 */

const MONEY_MARK = "Plain number in the document's currency";

/* ------------------------- OCR number index --------------------------- */

const NUM_TOKEN = /(?:[$€£]\s?)?\(?-?\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?\)?|(?:[$€£]\s?)?\(?-?\d+(?:[.,]\d{1,2})?\)?(?:\s?(?:CR|DR|USD|MXN|EUR))?/gi;

const cents = (n) => Math.round(Math.abs(n) * 100);

/** Every number in the text, in every plausible reading, as integer cents. */
function indexNumbers(text) {
  const all = new Set();
  const moneyLike = new Set();

  for (const m of text.matchAll(NUM_TOKEN)) {
    const raw = m[0];
    const hasSymbol = /[$€£]/.test(raw) || /(CR|DR|USD|MXN|EUR)$/i.test(raw.trim()) || /^\(.*\)$/.test(raw.trim());
    const digits = raw.replace(/[^\d.,\s]/g, "").replace(/\s+/g, "");
    if (!digits) continue;

    const readings = new Set();
    const hasDot = digits.includes(".");
    const hasComma = digits.includes(",");
    const lastDot = digits.lastIndexOf(".");
    const lastComma = digits.lastIndexOf(",");

    const us = (s) => Number(s.replace(/,/g, ""));
    const eu = (s) => Number(s.replace(/\./g, "").replace(",", "."));

    if (hasDot && hasComma) {
      readings.add(lastDot > lastComma ? us(digits) : eu(digits));
    } else if (hasComma) {
      readings.add(us(digits)); // 1,234 as thousands
      readings.add(eu(digits)); // 1,23 as decimal comma
    } else if (hasDot) {
      readings.add(Number(digits));
      readings.add(Number(digits.replace(/\./g, ""))); // 1.234 as thousands
    } else {
      readings.add(Number(digits));
    }

    const twoDecimals = /[.,]\d{2}$/.test(digits);
    const grouped = /\d[.,]\d{3}/.test(digits);
    const looksMoney = hasSymbol || twoDecimals || grouped;

    for (const r of readings) {
      if (!Number.isFinite(r)) continue;
      const c = cents(r);
      all.add(c);
      if (looksMoney) moneyLike.add(c);
    }
  }
  return { all, moneyLike };
}

/* --------------------------- schema walking --------------------------- */

function walk(schema, data, path, visit) {
  if (!schema || data === undefined) return;
  if (schema.type === "array" && Array.isArray(data)) {
    data.forEach((item, i) => walk(schema.items, item, `${path}[${i}]`, visit));
    return;
  }
  if (schema.type === "object" && data && typeof data === "object") {
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      walk(sub, data[k], path ? `${path}.${k}` : k, visit);
    }
    return;
  }
  visit(schema, data, path);
}

const isMoney = (schema) => typeof schema.description === "string" && schema.description.includes(MONEY_MARK);

/* ------------------------------- checks ------------------------------- */

function checkEvidence(schema, data, text) {
  const { all, moneyLike } = indexNumbers(text);
  const issues = [];
  let checked = 0;

  walk(schema, data, "", (leaf, value, path) => {
    if (!isMoney(leaf) || typeof value !== "number") return;
    checked++;

    // Derived values (annual -> monthly) are not printed; the annual figure is.
    if (/monthly_amount$/.test(path) && isDerived(data, path)) return;

    const c = cents(value);
    if (!all.has(c)) {
      issues.push({
        severity: "warn",
        path,
        code: "not_in_document",
        message: `${fmt(value)} was not found in the document text. It may be calculated, misread, or invented. Verify it.`,
      });
    } else if (!moneyLike.has(c) && c >= 10000 && c % 100 === 0) {
      issues.push({
        severity: "warn",
        path,
        code: "not_money_like",
        message: `${fmt(value)} only appears as a bare number (no $ sign or decimals). It may be an ID, ZIP code or quantity rather than money.`,
      });
    }
  });
  return { issues, checked };
}

function isDerived(root, path) {
  const parent = getPath(root, path.replace(/\.[^.]+$/, ""));
  return Boolean(parent && parent.converted_from_annual === true);
}

function getPath(obj, path) {
  if (!path) return obj;
  return path.split(".").reduce((o, part) => {
    if (o == null) return o;
    const m = /^(\w+)\[(\d+)\]$/.exec(part);
    return m ? o[m[1]]?.[Number(m[2])] : o[part];
  }, obj);
}

const near = (a, b, tol = 0.02) => Math.abs(a - b) <= tol;
const num = (v) => (typeof v === "number" ? v : null);
const fmt = (n) => (Math.abs(n) >= 1000 ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : n.toFixed(2));
const sum = (arr) => arr.reduce((s, v) => s + v, 0);

function lineItemMath(items, base) {
  const issues = [];
  (items || []).forEach((it, i) => {
    const q = num(it.quantity);
    const u = num(it.unit_price);
    const a = num(it.amount);
    if (q != null && u != null && a != null && !near(q * u, a, 0.05)) {
      issues.push({
        severity: "warn",
        path: `${base}[${i}]`,
        code: "line_math",
        message: `Quantity × unit price is ${fmt(q * u)} but the line amount is ${fmt(a)}.`,
      });
    }
  });
  return issues;
}

function totalsMath(d) {
  const issues = [];
  const items = (d.line_items || []).map((i) => num(i.amount)).filter((v) => v != null);
  const subtotal = num(d.subtotal);
  if (items.length && subtotal != null && !near(sum(items), subtotal, 0.05)) {
    issues.push({
      severity: "warn",
      path: "subtotal",
      code: "subtotal_mismatch",
      message: `Line items add up to ${fmt(sum(items))} but the subtotal is ${fmt(subtotal)}. A line may be missing or misread.`,
    });
  }
  const total = num(d.total) ?? num(d.total_credit);
  if (subtotal != null && total != null) {
    const expected = subtotal + (num(d.tax) ?? 0) + (num(d.fuel_surcharge) ?? 0);
    if (!near(expected, total, 0.05)) {
      issues.push({
        severity: "warn",
        path: "total",
        code: "total_mismatch",
        message: `Subtotal + tax${num(d.fuel_surcharge) != null ? " + surcharge" : ""} is ${fmt(expected)} but the total is ${fmt(total)}.`,
      });
    }
  }
  return issues;
}

function bankMath(d) {
  const issues = [];
  const txns = d.transactions || [];
  if (!txns.length) return issues;

  // running balance
  let bad = 0;
  let firstBad = null;
  for (let i = 1; i < txns.length; i++) {
    const prev = num(txns[i - 1].balance);
    const cur = txns[i];
    const b = num(cur.balance);
    if (prev == null || b == null) continue;
    const expected = prev + (num(cur.credit) ?? 0) - (num(cur.debit) ?? 0);
    if (!near(expected, b, 0.05)) {
      bad++;
      if (firstBad == null) firstBad = i;
    }
  }
  if (bad) {
    issues.push({
      severity: "warn",
      path: `transactions[${firstBad}]`,
      code: "running_balance",
      message: `${bad} running-balance step${bad > 1 ? "s do" : " does"} not reconcile (first at row ${firstBad + 1}). A transaction may be missing or misread.`,
    });
  }

  const debits = sum(txns.map((t) => num(t.debit) ?? 0));
  const credits = sum(txns.map((t) => num(t.credit) ?? 0));
  if (num(d.total_debits) != null && !near(debits, d.total_debits, 0.05)) {
    issues.push({ severity: "warn", path: "total_debits", code: "debits_mismatch", message: `Extracted debits add up to ${fmt(debits)} but the statement total is ${fmt(d.total_debits)}.` });
  }
  if (num(d.total_credits) != null && !near(credits, d.total_credits, 0.05)) {
    issues.push({ severity: "warn", path: "total_credits", code: "credits_mismatch", message: `Extracted credits add up to ${fmt(credits)} but the statement total is ${fmt(d.total_credits)}.` });
  }
  return issues;
}

function residentMath(d) {
  const p = num(d.previous_balance), pay = num(d.payments_credits), n = num(d.new_charges), due = num(d.amount_due);
  if ([p, pay, n, due].every((v) => v != null) && !near(p - Math.abs(pay) + n, due, 0.05)) {
    return [{ severity: "warn", path: "amount_due", code: "balance_forward", message: `Previous balance − payments + new charges is ${fmt(p - Math.abs(pay) + n)} but the amount due is ${fmt(due)}.` }];
  }
  return [];
}

function arithmetic(type, d) {
  let issues = [];
  if (Array.isArray(d.line_items)) issues = issues.concat(lineItemMath(d.line_items, "line_items"));
  if (["invoice", "receipt", "credit_memo", "purchase_order"].includes(type)) issues = issues.concat(totalsMath(d));
  if (type === "bank_statement") issues = issues.concat(bankMath(d));
  if (type === "resident_statement") issues = issues.concat(residentMath(d));
  return issues;
}

/* ---------------------------------- PII --------------------------------- */

const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;

function redactPii(value, path, hits) {
  if (typeof value === "string") {
    if (SSN.test(value)) {
      hits.push(path);
      SSN.lastIndex = 0;
      return value.replace(SSN, "[redacted SSN]");
    }
    SSN.lastIndex = 0;
    return value;
  }
  if (Array.isArray(value)) return value.map((v, i) => redactPii(v, `${path}[${i}]`, hits));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactPii(v, path ? `${path}.${k}` : k, hits);
    return out;
  }
  return value;
}

/* --------------------------------- main --------------------------------- */

/** Counts are computed, not asked of the model (which miscounts long tables). */
function derive(data) {
  const out = { ...data };
  if ("transaction_count" in out && Array.isArray(out.transactions)) out.transaction_count = out.transactions.length;
  if ("claim_count" in out && Array.isArray(out.claims)) out.claim_count = out.claims.length;
  return out;
}

function isEmptyResult(d) {
  const skip = new Set(["additional_fields", "conflicts", "extraction_notes", "evidence_meta"]);
  const has = (v) => (Array.isArray(v) ? v.some(has) : v && typeof v === "object" ? Object.values(v).some(has) : v !== null && v !== "" && v !== undefined);
  return !Object.entries(d).some(([k, v]) => !skip.has(k) && has(v));
}

/**
 * @returns {{data: object, issues: object[], checked: number}}
 */
function validate(template, data, ocrText) {
  const hits = [];
  const clean = redactPii(derive(data), "", hits);

  let issues = [];
  const ev = checkEvidence(template.schema, clean, ocrText);
  issues = issues.concat(ev.issues, arithmetic(template.type, clean));

  for (const path of hits) {
    issues.push({ severity: "warn", path, code: "pii_redacted", message: "An SSN-shaped value was found here and redacted. Identity numbers are never returned." });
  }
  for (const c of clean.conflicts || []) {
    issues.push({ severity: "warn", path: "conflicts", code: "document_conflict", message: c });
  }
  if (isEmptyResult(clean)) {
    issues.push({ severity: "warn", path: "", code: "empty_result", message: "Nothing could be extracted from this document." });
  }

  return { data: clean, issues, checked: ev.checked };
}

module.exports = { validate, indexNumbers };

"use strict";

/**
 * Acceptance criteria for one document inside a case: freshness,
 * completeness, source strength and accuracy. Whose document it is is not
 * checked: every file added to a case is taken to be about the same applicant. File, readability and relevance
 * were already decided by the pipeline.
 *
 * Verdicts: accepted | needs_review | rejected | not_relevant
 * A reviewer can approve (count it anyway) or exclude (never count it).
 */

const { documentDates } = require("./evidence");
const { iso, daysBetween } = require("./dates");
const templates = require("./templates");
const categories = require("./categories");

const NAME_NOISE = new Set(["mr", "mrs", "ms", "dr", "jr", "sr", "ii", "iii", "and", "or", "the", "co", "of", "poa", "estate", "trust"]);

const nameTokens = (s) =>
  String(s || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t && !NAME_NOISE.has(t));

/* Types whose figures go stale, and how old they may be (days). null = per-case setting. */
const MAX_AGE = {
  bank_statement: null, brokerage_statement: null, mortgage_statement: null, pay_stub: null,
  insurance_policy_statement: 365, ltc_benefit_statement: 365, property_valuation: 365,
  commitment_letter: 365, medicaid_notice: 180, care_plan: 180, settlement_statement: 365,
  other_asset_document: 365, family_worksheet: 365, household_summary: 365, unknown_financial: 365,
  trust_document: 365,
};
const ANNUAL_LETTERS = new Set(["benefit_letter", "pension_statement"]);
/* Old copies of these still prove past transfers. */
const KEEPS_HISTORY = new Set(["bank_statement", "check", "other_asset_document"]);
const CLAIM_ONLY = new Set(["family_worksheet", "household_summary"]);
const SERIOUS = new Set(["pages_not_analysed", "truncated", "not_in_document", "subtotal_mismatch", "total_mismatch", "running_balance", "debits_mismatch", "credits_mismatch", "document_conflict", "empty_result"]);

const TAX_TYPES = new Set(["tax_form_1099", "tax_return"]);

/** Which age rule a document type follows. */
function ageRuleOf(type) {
  if (type === "check") return "none";
  if (TAX_TYPES.has(type)) return "tax_year";
  if (ANNUAL_LETTERS.has(type)) return "this_year";
  const days = MAX_AGE[type];
  return days === 365 ? "one_year" : days === 180 ? "six_months" : "setting";
}

/** The rules as a table: every type that is validated, grouped by its age limit. */
function ageRules() {
  const validated = templates.all().filter((t) => t.feeds.length);
  return [
    ["setting", null], ["one_year", "1 year"], ["six_months", "6 months"],
    ["this_year", "This year's"], ["tax_year", "Last year or newer"], ["none", "No age limit"],
  ].map(([key, label]) => {
    const mine = validated.filter((t) => ageRuleOf(t.type) === key);
    return { key, label, types: mine.map((t) => t.type), names: mine.map((t) => t.label) };
  });
}

function freshness(type, data, dates, asOf, settings, custom) {
  // A reviewer's own limit for this document replaces the standard rule.
  const own = Number.isInteger(custom) && custom > 0 ? custom : null;
  if (!own && type === "check") return { ok: true };
  if (!own && TAX_TYPES.has(type)) {
    const year = Number(data.tax_year) || dates.effective?.getUTCFullYear();
    if (!year) return { ok: false, review: "The tax year could not be read." };
    return year >= asOf.getUTCFullYear() - 1 ? { ok: true } : { ok: false, stale: `This tax form is for ${year}. Please upload the latest year.` };
  }
  const d = dates.effective;
  if (!d) return { ok: false, review: "No document date could be read, so its age cannot be checked." };
  if (daysBetween(asOf, d) > 45) return { ok: false, review: `The document is dated ${iso(d)}, after the case date.` };
  if (!own && ANNUAL_LETTERS.has(type)) {
    const current = d.getUTCFullYear() === asOf.getUTCFullYear() || (d.getUTCFullYear() === asOf.getUTCFullYear() - 1 && d.getUTCMonth() >= 10);
    return current ? { ok: true } : { ok: false, stale: `This letter is dated ${iso(d)}. Please upload one for ${asOf.getUTCFullYear()}.` };
  }
  const limit = own ?? MAX_AGE[type] ?? settings.maxStatementAgeDays;
  return daysBetween(d, asOf) <= limit ? { ok: true } : { ok: false, stale: `This document is dated ${iso(d)}. Please upload one from the last ${limit} days.` };
}

/** @param {object} doc one document result from the pipeline */
function checkDocument(doc, asOf, settings, decision) {
  const data = doc.data || {};
  const dates = documentDates(data);
  const base = {
    verdict: "needs_review",
    reasons: [],
    checks: [],
    date: iso(dates.effective),
    dates,
    useCurrent: false, // may feed balances, income and other point-in-time figures
    useHistory: false, // may feed transfers and statement coverage
    claim: false,
  };
  const check = (name, ok, detail) => base.checks.push({ name, ok, detail: detail || null });

  if (doc.status === "not_relevant" || doc.status === "not_financial") {
    check("Relevance", false, doc.message);
    return { ...base, verdict: "not_relevant", reasons: [doc.message || "This document cannot feed any of the fields."] };
  }
  if (doc.status !== "ok") {
    check("Readability", false, doc.message);
    const verdict = doc.status === "needs_review" ? "needs_review" : "rejected";
    // Nothing was extracted, so approving it cannot count anything.
    return { ...base, verdict, reasons: [doc.message || "Nothing could be extracted."] };
  }
  check("Relevance", true);

  const review = [];

  const fresh = freshness(doc.document_type, data, dates, asOf, settings, doc.maxAgeDays);
  check("Freshness", fresh.ok, fresh.stale || fresh.review);
  if (fresh.review) review.push(fresh.review);

  const serious = (doc.issues || []).filter((i) => SERIOUS.has(i.code));
  check("Accuracy and completeness", !serious.length, serious[0]?.message);
  if (serious.length) review.push(...serious.slice(0, 3).map((i) => i.message));

  base.claim = CLAIM_ONLY.has(doc.document_type) || data.is_family_prepared === true;
  check("Source strength", !base.claim, base.claim ? "Family-prepared: a claim, not proof." : null);
  if (base.claim) review.push("Family-prepared documents do not count until a reviewer approves them or institutional proof is added.");

  const aiCategory = doc.gate?.category;
  if (aiCategory && !doc.reviewerCategory && aiCategory !== categories.ofType(doc.document_type).key) {
    review.push("Please check the category.");
  }
  if (doc.document_type === "trust_document") review.push("Trust assets count only after a reviewer approves them.");
  if (doc.used_default_template || doc.document_type === "unknown_financial") review.push("This document did not match a known type.");

  let verdict = review.length ? "needs_review" : "accepted";
  if (fresh.stale && !KEEPS_HISTORY.has(doc.document_type)) verdict = "rejected";
  const reasons = fresh.stale ? [fresh.stale, ...review] : review;

  let useCurrent = verdict === "accepted" && !fresh.stale;
  let useHistory = verdict === "accepted";
  if (fresh.stale && KEEPS_HISTORY.has(doc.document_type)) {
    verdict = review.length ? "needs_review" : "accepted";
    useCurrent = false;
    useHistory = !review.length;
    reasons[0] = `${fresh.stale} It still counts toward transfer history.`;
  }
  if (decision === "approve") {
    return { ...base, verdict: "accepted", reasons: ["Approved by a reviewer.", ...reasons], useCurrent: true, useHistory: true, approved: true };
  }
  if (decision === "exclude") {
    return { ...base, verdict: "rejected", reasons: ["Excluded by a reviewer."], useCurrent: false, useHistory: false, excluded: true };
  }
  return { ...base, verdict, reasons, useCurrent, useHistory };
}

module.exports = { checkDocument, nameTokens, ageRules };

"use strict";

/**
 * Turns one extracted document into evidence items for the ten fields. Each
 * template has its own shape; after this step they all look the same.
 */

const { parseDate } = require("./dates");

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);
const first = (...values) => values.find((v) => v !== null && v !== undefined && v !== "") ?? null;
const last4 = (v) => {
  const digits = String(v || "").replace(/\D/g, "");
  return digits.length >= 3 ? digits.slice(-4) : null;
};

/** The date a document speaks for, and the period it covers. */
function documentDates(data) {
  const meta = data.evidence_meta || {};
  const start = parseDate(first(meta.period_start, data.statement_period_start));
  const end = parseDate(first(meta.period_end, data.statement_period_end));
  const issued = parseDate(
    first(meta.issue_date, data.pay_date, data.notice_date, data.statement_date, data.document_date, data.date, data.start_date),
  );
  return { start, end, issued, effective: end || issued };
}

/* ------------------------------- income ------------------------------- */

const CATEGORIES = [
  ["excluded", /long.?term.?care|\bltc\b|gift|family (help|support|contribution)|from (son|daughter)|own account|internal transfer|refund/i],
  ["social_security", /social security|\bssa\b|\bssi\b|soc sec|seguro social/i],
  ["va", /veteran|\bva\b|aid and attendance/i],
  ["salary", /salary|payroll|wage|pay ?stub|paycheck/i],
  ["annuity", /annuity/i],
  ["ira", /\bira\b|\brmd\b|401\s?\(?k|required minimum|distribution/i],
  ["pension", /pension|retirement/i],
  ["interest", /interest/i],
  ["dividend", /dividend/i],
  ["rental", /\brent/i],
];

function incomeCategory(text) {
  return CATEGORIES.find(([, re]) => re.test(text || ""))?.[0] || "other";
}

const PER_MONTH = { weekly: 52 / 12, biweekly: 26 / 12, semimonthly: 2, monthly: 1, annual: 1 / 12 };

/** Higher wins when several documents describe the same income. */
const INCOME_RANK = { benefit_letter: 5, pay_stub: 5, pension_statement: 5, bank_statement: 3, tax_form_1099: 2, tax_return: 2 };

function incomeItems(type, data) {
  if (type === "pay_stub") {
    const factor = PER_MONTH[data.pay_frequency];
    const monthly = (v) => (num(v) != null && factor ? Math.round(v * factor * 100) / 100 : null);
    if (num(data.gross_pay) == null && num(data.net_pay) == null) return [];
    return [{
      category: "salary", source: data.employer || "Salary", owner: data.employee_name,
      gross: monthly(data.gross_pay), net: monthly(data.net_pay), amount: null,
      problem: factor ? null : "The pay frequency is not stated, so a monthly amount cannot be calculated.",
    }];
  }
  return list(data.income_streams).map((s) => {
    const isNet = s.is_net_of_deductions === true;
    const monthly = num(s.monthly_amount);
    return {
      category: incomeCategory(`${s.source || ""} ${s.note || ""}`),
      source: s.source || "Income",
      owner: s.owner || null,
      gross: first(num(s.gross_monthly_amount), isNet ? null : monthly),
      net: first(num(s.net_monthly_amount), isNet ? monthly : null),
      amount: monthly,
      conditional: s.is_conditional === true,
      approximate: s.is_approximate === true,
      problem: null,
    };
  }).filter((i) => i.gross != null || i.net != null);
}

/* ------------------------------- assets ------------------------------- */

const RESTRICTIONS = new Set(["irrevocable_trust", "owned_by_other", "pledged_as_collateral", "ring_fenced"]);

function assetItems(data) {
  return list(data.accounts).map((a) => {
    const balance = first(num(a.balance), num(a.ending_balance));
    if (balance == null) return null;
    // CDs, retirement accounts, annuities and policies are not "partly liquid":
    // they are counted at what they would be worth in cash (see aggregate.js).
    let liquidity = a.liquidity || null;
    if (!liquidity) liquidity = ["checking", "savings", "money_market", "cash", "brokerage"].includes(a.account_type) ? "liquid" : "partial";
    return {
      label: a.label || a.account_type || "Account",
      accountType: a.account_type || "other",
      number: last4(a.masked_number),
      institution: first(data.bank_name, data.issuer, data.evidence_meta?.issuer),
      owner: first(a.owner, data.account_holder),
      balance,
      liquidity,
      approximate: a.is_approximate === true,
      interestRate: num(a.interest_rate),
      termMonths: num(a.term_months),
      maturity: parseDate(a.maturity_date),
      penalty: num(a.early_withdrawal_penalty),
      annuityKind: a.annuity_kind || null,
      surrenderPercent: num(a.surrender_charge_percent),
      policyLoan: num(a.policy_loan),
      restriction: RESTRICTIONS.has(a.restriction) ? a.restriction : null,
    };
  }).filter(Boolean);
}

/* ------------------------------ transfers ----------------------------- */

function transferItems(type, data) {
  if (type === "check") {
    const amount = num(data.amount_numeric);
    if (amount == null) return [];
    return [{ amount, date: parseDate(data.date), recipient: data.payee || null, ambiguous: true, note: data.memo ? `Memo: ${data.memo}` : "A check on its own: confirm it was paid out, and whether it was a gift or a bill." }];
  }
  return list(data.transfers)
    .filter((t) => num(t.amount) != null && t.direction !== "in" && t.direction !== "internal" && t.lookback_relevant !== false)
    .map((t) => ({
      amount: Math.abs(t.amount),
      date: parseDate(t.date),
      recipient: t.recipient || null,
      ambiguous: t.is_gift !== "yes",
      note: t.memo ? `Memo: ${t.memo}` : t.note || null,
    }));
}

/* --------------------------- LTC, home, other ------------------------- */

const DAYS_PER_MONTH = 365 / 12;

function ltcItems(type, data) {
  if (type === "ltc_benefit_statement") {
    const paid = num(data.monthly_benefit_paid);
    const policy = first(num(data.monthly_maximum), num(data.daily_benefit) != null ? Math.round(data.daily_benefit * DAYS_PER_MONTH * 100) / 100 : null);
    return [{
      carrier: data.carrier || null,
      status: data.benefit_status || "policy_only",
      paid,
      policy,
      lifetimeMax: num(data.lifetime_max),
      used: num(data.benefits_used),
      monthsStated: num(data.benefit_months_remaining),
      unlimited: data.unlimited_benefit_period === true,
    }];
  }
  return list(data.insurance)
    .filter((p) => /long.?term|\bltc\b/i.test(`${p.type || ""} ${p.policy || ""}`) || num(p.daily_benefit) != null)
    .map((p) => ({
      carrier: p.carrier || null,
      status: "policy_only",
      paid: null,
      policy: num(p.daily_benefit) != null ? Math.round(p.daily_benefit * DAYS_PER_MONTH * 100) / 100 : null,
      lifetimeMax: num(p.lifetime_max),
      used: num(p.benefits_used),
      monthsStated: null,
      unlimited: false,
    }));
}

function propertyItems(type, data) {
  if (type !== "property_valuation" || num(data.market_value) == null) return [];
  return [{ address: data.property_address || null, value: data.market_value, basis: data.value_basis || "other", owner: data.owner_name || null }];
}

function lienItems(data) {
  return list(data.liabilities)
    .filter((l) => num(l.outstanding_balance) != null)
    .filter((l) => ["mortgage", "reverse_mortgage"].includes(l.liability_type) || /home|house|property|residence|heloc|\b(st|street|ave|road|rd|lane|drive)\b/i.test(l.secured_against || ""))
    .map((l) => ({ label: l.label || l.liability_type || "Home loan", number: last4(l.masked_number || l.label), balance: Math.max(0, l.outstanding_balance), owner: l.owner || null }));
}

function saleItems(type, data) {
  if (type !== "settlement_statement") return [];
  return list(data.timed_proceeds).filter((p) => num(p.amount) != null).map((p) => ({ amount: p.amount, estimate: p.is_estimate === true }));
}

function commitmentItems(type, data) {
  if (type !== "commitment_letter" || num(data.monthly_amount) == null) return [];
  return [{ committer: data.committer_name || null, amount: data.monthly_amount, signed: data.signed === true, start: parseDate(data.start_date), end: parseDate(data.end_date) }];
}

/** Everything one document says, keyed by evidence kind. */
function collect(type, data) {
  return {
    income: incomeItems(type, data),
    assets: assetItems(data),
    transfers: transferItems(type, data),
    ltc: ltcItems(type, data),
    property: propertyItems(type, data),
    liens: lienItems(data),
    sale: saleItems(type, data),
    commitment: commitmentItems(type, data),
    medicaid: type === "medicaid_notice" && data.status ? [{ status: data.status }] : [],
    stay: type === "care_plan" && num(data.planned_stay_months) > 0 ? [{ months: data.planned_stay_months }] : [],
  };
}

module.exports = { collect, documentDates, incomeCategory, INCOME_RANK };

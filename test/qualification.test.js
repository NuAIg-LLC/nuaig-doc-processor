"use strict";

const test = require("node:test");
const assert = require("node:assert");
const templates = require("../src/lib/templates");
const { decide } = require("../src/lib/classify");
const { evaluateCase } = require("../src/lib/aggregate");
const { parseDate, iso } = require("../src/lib/dates");

const CASE = { asOfDate: "2026-12-01" };
const meta = (date, extra = {}) => ({ evidence_meta: { issue_date: date, ...extra } });

let n = 0;
const file = (type, data, extra = {}) => {
  const id = `f${++n}`;
  return { id, result: { filename: `${id}.pdf`, status: "ok", documents: [{ index: 0, status: "ok", document_type: type, label: type, data, issues: [], ...extra }] } };
};
const run = (files, more = {}) => evaluateCase({ case: CASE, files, ...more });
const field = (r, key) => r.fields.find((f) => f.key === key);

const payStub = (employer, gross, net, date, frequency = "monthly") =>
  file("pay_stub", { employer, employee_name: "Ruth Kessler", pay_date: date, pay_frequency: frequency, gross_pay: gross, net_pay: net, ...meta(date) });
const pension = (amount, date = "2026-11-01") =>
  file("pension_statement", { income_streams: [{ source: "Lakeshore Teachers Pension", monthly_amount: amount }], ...meta(date) });
const bank = ({ date = "2026-11-30", start = "2026-11-01", balance = 4000, number = "XXXX-1187", income = [], transfers = [] } = {}) =>
  file("bank_statement", {
    account_holder: "Ruth Kessler", bank_name: "Northwoods", statement_period_start: start, statement_period_end: date,
    accounts: [{ label: "Checking", account_type: "checking", masked_number: number, ending_balance: balance, liquidity: "liquid" }],
    income_streams: income, transfers, ...meta(date, { period_start: start, period_end: date }),
  });

test("every relevant template names only real fields", () => {
  const keys = new Set(run([]).fields.map((f) => f.key));
  assert.strictEqual(keys.size, 10);
  for (const t of templates.all()) for (const k of t.feeds) assert.ok(keys.has(k), `${t.type}: ${k}`);
});

test("relevance gate: vendor paperwork is refused, a Medicaid notice without money passes", () => {
  const seg = (document_type) => ({ document_type, is_financial: true, confidence: 0.95, pages: [1] });
  for (const type of ["invoice", "w9", "purchase_order", "debt_statement"]) {
    assert.strictEqual(decide(seg(type), "Total $10.00").action, "not_relevant", type);
  }
  assert.strictEqual(decide(seg("medicaid_notice"), "Your application is pending.").action, "extract");
});

test("two different income sources are added", () => {
  const r = run([payStub("Acme Hardware", 2000, 1700, "2026-11-15"), pension(1388.15)]);
  assert.strictEqual(field(r, "monthlyIncome").value, 3388.15);
  assert.strictEqual(field(r, "monthlyIncome").status, "confirmed");
});

// Duplicate tracking is off (DEDUPE in aggregate.js): every approved line counts on its own and the reviewer spots repeats.
test("two salary slips both count; nothing is merged", () => {
  const r = run([payStub("Acme Hardware", 1900, 1600, "2026-10-15"), payStub("Acme Hardware", 2000, 1700, "2026-11-15")]);
  assert.strictEqual(field(r, "monthlyIncome").value, 3900);
});

test("a salary slip and the matching bank deposit both count", () => {
  const r = run([
    payStub("Acme Hardware", 2000, 1700, "2026-11-15"),
    bank({ income: [{ source: "Payroll deposit", monthly_amount: 1700, is_net_of_deductions: true }] }),
  ]);
  assert.strictEqual(field(r, "monthlyIncome").value, 3700);
});

test("net basis uses take-home pay; biweekly pay is converted", () => {
  const r = evaluateCase({ case: { ...CASE, settings: { incomeBasis: "net" } }, files: [payStub("Acme", 1200, 1000, "2026-11-15", "biweekly")] });
  assert.strictEqual(field(r, "monthlyIncome").value, 2166.67);
});

test("a stale salary slip is rejected and nothing is counted", () => {
  const r = run([payStub("Acme", 2000, 1700, "2026-03-15")]);
  assert.strictEqual(r.documents[0].verdict, "rejected");
  assert.strictEqual(field(r, "monthlyIncome").value, null);
});

test("no name is needed: a document with no person on it still counts", () => {
  const r = run([pension(900)]);
  assert.strictEqual(r.documents[0].verdict, "accepted");
  assert.ok(!r.documents[0].checks.some((c) => c.name === "Ownership"));
  assert.strictEqual(field(r, "monthlyIncome").value, 900);
});

test("a document held for review counts once approved", () => {
  const doubtful = pension(900);
  doubtful.result.documents[0].issues = [{ code: "not_in_document", message: "Check this amount." }];
  assert.strictEqual(field(run([doubtful]), "monthlyIncome").value, null);
  const after = run([doubtful], { reviews: { [`${doubtful.id}#0`]: "approve" } });
  assert.strictEqual(field(after, "monthlyIncome").value, 900);
});

test("liquid assets: every statement line is added on its own", () => {
  const r = run([
    bank({ date: "2026-10-31", start: "2026-10-01", balance: 9999 }),
    bank({ balance: 4000 }),
    bank({ balance: 1500.5, number: "XXXX-5502" }),
  ]);
  assert.strictEqual(field(r, "liquidAssets").value, 15499.5);
});

test("transfers: each line counts on its own; partial history is never confirmed", () => {
  const gift = { date: "2026-11-09", amount: 12000, direction: "out", recipient: "Tyler", is_gift: "yes", lookback_relevant: true };
  const check = file("check", { payer: "Ruth Kessler", payee: "Tyler", date: "2026-11-10", amount_numeric: 12000, ...meta("2026-11-10") });
  const r = run([bank({ transfers: [gift] }), check]);
  assert.strictEqual(field(r, "recentTransfers").value, 24000);
  assert.strictEqual(field(r, "recentTransfers").status, "needs_review");
  assert.strictEqual(field(r, "monthsSinceLargestTransfer").value, 0);
});

test("no transfers in one month of statements is unknown, not zero", () => {
  const f = field(run([bank()]), "recentTransfers");
  assert.strictEqual(f.value, null);
  assert.strictEqual(f.status, "needs_review");
});

test("home equity needs a value; loans are subtracted", () => {
  const home = file("property_valuation", { owner_name: "Ruth Kessler", market_value: 250000, value_basis: "appraisal", ...meta("2026-09-01") });
  const loan = file("mortgage_statement", { liabilities: [{ label: "Mortgage", liability_type: "mortgage", outstanding_balance: 90000 }], ...meta("2026-11-01") });
  assert.strictEqual(field(run([loan]), "homeEquity").value, null);
  assert.strictEqual(field(run([home, loan]), "homeEquity").value, 160000);
  assert.strictEqual(field(run([home, loan]), "homeEquity").status, "confirmed");
  assert.strictEqual(field(run([home]), "homeEquity").status, "needs_review");
});

test("LTC: months remaining calculated; policy coverage alone is not a benefit", () => {
  const paying = file("ltc_benefit_statement", { insured_name: "Ruth Kessler", benefit_status: "paying", monthly_benefit_paid: 3000, lifetime_max: 100000, benefits_used: 10000, ...meta("2026-10-01") });
  assert.strictEqual(field(run([paying]), "ltcMonthsRemaining").value, 30);
  const policy = file("ltc_benefit_statement", { insured_name: "Ruth Kessler", benefit_status: "policy_only", daily_benefit: 150, ...meta("2026-10-01") });
  const r = run([policy]);
  assert.strictEqual(field(r, "monthlyLtcBenefit").value, null);
  assert.strictEqual(field(r, "ltcMonthsRemaining").value, null);
});

test("family worksheets never count on their own", () => {
  const sheet = file("family_worksheet", { is_family_prepared: true, income_streams: [{ source: "Pension", monthly_amount: 1400 }], ...meta("2026-11-01") });
  assert.strictEqual(field(run([sheet]), "monthlyIncome").value, null);
});

test("export: unknown stays null, manual entries count, ongoing is explicit", () => {
  const empty = run([]);
  assert.strictEqual(empty.profile.ready, false);
  assert.strictEqual(empty.profile.values.liquidAssetsCents, null);
  const manual = {
    monthlyIncome: "3,000", liquidAssets: "0", monthlyLtcBenefit: "0", ltcMonthsRemaining: "ongoing", homeEquity: "0",
    responsibleParty: "0", recentTransfers: "0", monthsSinceLargestTransfer: "none", plannedLengthOfStay: "36", medicaidStatus: "none",
  };
  const done = run([], { manual });
  assert.strictEqual(done.profile.ready, true);
  assert.strictEqual(done.profile.values.monthlyIncomeCents, 300000);
  assert.strictEqual(done.profile.values.ltcBenefitRemainingMonths, null);
});

test("dates", () => {
  assert.strictEqual(iso(parseDate("10/09/2026")), "2026-10-09");
  assert.strictEqual(iso(parseDate("October 9, 2026")), "2026-10-09");
  assert.strictEqual(parseDate("sometime"), null);
});

// ---- asset rules: net value, not a liquid / not-liquid switch ----
const acct = (extra) => ({ id: "a", result: { filename: "a.pdf", status: "ok", documents: [{ index: 0, pages: [1], status: "ok", document_type: "bank_statement", label: "x", issues: [], gate: { confidence: 0.9, summary: "x" }, data: { statement_period_start: "2026-10-01", statement_period_end: "2026-10-31", accounts: [{ label: "Acct", balance: 50000, ending_balance: 50000, ...extra }], evidence_meta: { issue_date: "2026-10-31" } } }] } });
const liquid = (extra) => field(run([acct(extra)]), "liquidAssets");

test("assets: a CD counts at its balance less the early-withdrawal penalty", () => {
  assert.strictEqual(liquid({ account_type: "cd", interest_rate: 4, term_months: 12 }).value, 49000); // 6 months' interest
  assert.strictEqual(liquid({ account_type: "cd", interest_rate: 4, term_months: 6 }).value, 49500); // 3 months' interest
  assert.strictEqual(liquid({ account_type: "cd", early_withdrawal_penalty: 700 }).value, 49300); // the document's own figure wins
  assert.strictEqual(liquid({ account_type: "cd" }).value, 50000); // no terms stated: in full, and it says so
});

test("assets: a retirement account counts after tax, a policy at cash value", () => {
  assert.strictEqual(liquid({ account_type: "retirement" }).value, 50000); // no tax is taken off for now
  assert.strictEqual(field(evaluateCase({ case: { ...CASE, settings: { retirementTaxRate: 0.22 } }, files: [acct({ account_type: "retirement" })] }), "liquidAssets").value, 39000); // unless a rate is set
  assert.strictEqual(liquid({ account_type: "life_insurance", policy_loan: 5000 }).value, 45000);
});

test("assets: an annuity is income when paying out, an asset less its surrender charge when deferred", () => {
  assert.strictEqual(liquid({ account_type: "annuity", annuity_kind: "immediate" }).value, null);
  assert.strictEqual(liquid({ account_type: "annuity", annuity_kind: "deferred", surrender_charge_percent: 10 }).value, 45000);
});

test("assets: excluded items are never counted but are always listed with the reason", () => {
  for (const restriction of ["irrevocable_trust", "owned_by_other", "pledged_as_collateral", "ring_fenced"]) {
    const f = liquid({ account_type: "savings", restriction });
    assert.strictEqual(f.value, null);
    assert.ok(f.sources.some((s) => !s.counted && /^.*: Excluded: /.test(s.note)), restriction);
  }
  const illiquid = liquid({ account_type: "other", liquidity: "illiquid" });
  assert.ok(illiquid.sources.some((s) => !s.counted && /Excluded/.test(s.note)));
});

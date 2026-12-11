"use strict";

/**
 * Combines evidence from many documents into the ten qualification fields.
 * Plain code, no model: the same inputs always give the same totals.
 *
 * Only accepted documents add to a value. Everything else is listed as pending.
 * Unknown is null, never 0.
 *
 * Field statuses: confirmed | needs_review | conflict | not_found | manual
 */

const { FIELDS, MEDICAID_STATUSES, DEFAULT_SETTINGS } = require("./fields");
const { checkDocument, nameTokens } = require("./doccheck");
const { collect, INCOME_RANK } = require("./evidence");
const { parseDate, iso, daysBetween, monthsBetween, monthsAgo, monthKeys } = require("./dates");
const templates = require("./templates");
const { applyEdits } = require("./figures");

const cents = (n) => Math.round(n * 100);
const total = (items, pick) => items.reduce((s, i) => s + cents(pick(i)), 0) / 100;
const close = (a, b) => a != null && b != null && Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.01);
const time = (d) => (d ? d.getTime() : 0);
const unique = (a) => [...new Set(a.filter(Boolean))];
const money = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function result(key, value, status, { sources = [], notes = [] } = {}) {
  return { key, value, status, sources, notes: unique(notes) };
}

const ACCOUNT_KIND = {
  checking: "Checking account", savings: "Savings account", money_market: "Money market account", cd: "Certificate of deposit (CD)",
  brokerage: "Brokerage / investment account", retirement: "Retirement account (IRA / 401(k))", annuity: "Annuity",
  life_insurance: "Life insurance (cash value)", cash: "Cash", trust: "Trust asset", other: "Other asset",
};
const INCOME_KIND = {
  salary: "Salary / wages", social_security: "Social Security benefit", va: "VA benefit", annuity: "Annuity payment",
  ira: "IRA / retirement distribution", pension: "Pension", interest: "Interest", dividend: "Dividends", rental: "Rental income", excluded: "Other receipt", other: "Other income",
};
/** What a line is, financially: a CD, an IRA, a Social Security benefit, a home loan. */
function kindOf(item) {
  const group = String(item.ref || "").split(".")[0];
  if (group === "assets") return ACCOUNT_KIND[item.accountType] || "Account";
  if (group === "income") return INCOME_KIND[item.category] || "Income";
  if (group === "transfers") return "Transfer out of the household";
  if (group === "ltc") return "Long-term-care insurance policy";
  if (group === "property") return "Home value";
  if (group === "liens") return "Loan on the home";
  if (group === "sale") return "Home sale proceeds";
  if (group === "commitment") return "Family commitment";
  if (group === "medicaid") return "Medicaid status";
  if (group === "stay") return "Planned stay";
  return "Item";
}

function source(item, amount, counted, note, net = null) {
  return { kind: kindOf(item), net, docId: item.doc.id, filename: item.doc.filename, label: item.doc.label, date: item.doc.check.date, amount, counted, note: note || null, ref: item.ref, edited: Boolean(item.edited), original: item.original ?? null };
}

/**
 * Group items that describe the same thing. Two items from one document are
 * always different things: a document does not list the same income twice.
 */
/**
 * Duplicate tracking is OFF for now: every approved line is kept and counted on its own, and the
 * reviewer spots repeats on the Financial record. Set to true to bring back grouping (the same
 * income, account, policy, loan or transfer seen in two documents counted once).
 */
const DEDUPE = false;

function cluster(items, same) {
  if (!DEDUPE) return items.map((item) => [item]);
  const groups = [];
  for (const item of items) {
    const group = groups.find((g) => g.every((o) => o.doc.id !== item.doc.id) && g.some((o) => same(o, item)));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups;
}

/* ------------------------------- income ------------------------------- */

const GENERIC = new Set(["social", "security", "pension", "retirement", "salary", "payroll", "income", "benefit", "benefits", "deposit", "direct", "monthly", "payment", "va", "veterans", "annuity", "ira", "distribution", "interest", "dividend", "dividends", "rent", "rental", "wages", "ssa", "inc", "llc", "system", "fund"]);
const payerTokens = (s) => nameTokens(s).filter((t) => !GENERIC.has(t));

function sameIncome(a, b) {
  if (a.category !== b.category) return false;
  // One applicant has one Social Security benefit and one VA benefit.
  if (a.category === "social_security" || a.category === "va") return true;
  const p = payerTokens(a.source);
  const q = payerTokens(b.source);
  if (p.length && q.length && p.some((t) => q.includes(t))) return true;
  const amounts = (i) => [i.gross, i.net].filter((v) => v != null);
  return amounts(a).some((x) => amounts(b).some((y) => close(x, y)));
}

function monthlyIncome(docs, settings) {
  const items = [];
  const notes = [];
  for (const doc of docs) {
    for (const i of doc.evidence.income) {
      if (i.category === "excluded") {
        notes.push(`"${i.source}" is not counted as income (long-term-care, family support or internal money).`);
        continue;
      }
      items.push({ ...i, doc, rank: INCOME_RANK[doc.type] ?? 1 });
    }
  }
  // Strongest and newest first, so each group is led by its best document.
  items.sort((a, b) => b.rank - a.rank || time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective));

  const want = settings.incomeBasis === "net" ? "net" : "gross";
  const other = want === "net" ? "gross" : "net";
  const groups = cluster(items, sameIncome);
  const sources = [];
  const counted = [];
  let doubt = false;
  let conflict = false;

  for (const group of groups) {
    const usable = group.filter((i) => i.doc.check.useCurrent && !i.problem);
    if (!usable.length) {
      const i = group[0];
      // Stale or excluded documents are settled; only open questions hold the field back.
      if (i.doc.check.verdict === "needs_review" || (i.problem && i.doc.check.useCurrent)) doubt = true;
      sources.push(source(i, i[want] ?? i[other] ?? i.amount, false, `${i.source}: ${i.problem || "waiting: the document is not accepted"}`));
      continue;
    }
    const lead = usable.find((i) => i[want] != null) || usable[0];
    const value = lead[want] ?? lead[other];
    const rivals = usable.filter((i) => i !== lead && i.rank === lead.rank && i.doc.check.date && i.doc.check.date === lead.doc.check.date && i[want] != null && !close(i[want], value));
    if (rivals.length) {
      conflict = true;
      notes.push(`Two documents dated ${lead.doc.check.date} give different amounts for ${lead.source}.`);
    }
    // Same kind of income as an official source, but nothing ties them together: do not add it.
    const unsure = DEDUPE && lead.rank < 5 && !payerTokens(lead.source).length &&
      counted.some((c) => c.category === lead.category && c.rank === 5 && c.doc.id !== lead.doc.id);
    if (unsure) {
      doubt = true;
      sources.push(source(lead, value, false, `${lead.source}: possible duplicate of another ${lead.category.replace("_", " ")} source, so it was not added`));
      continue;
    }
    if (lead[want] == null) {
      doubt = true;
      notes.push(`${lead.source}: only the ${other} amount is available, but ${want} is required.`);
    }
    if (lead.conditional || lead.approximate) {
      doubt = true;
      notes.push(`${lead.source} is marked conditional or approximate.`);
    }
    if (["interest", "dividend", "ira", "other"].includes(lead.category)) {
      doubt = true;
      notes.push(`Confirm that "${lead.source}" really recurs every month.`);
    }
    counted.push({ ...lead, value });
    sources.push(source(lead, value, true, lead.source));
    for (const i of group) if (i !== lead) sources.push(source(i, i[want] ?? i[other], false, `${i.source}: same income, counted once`));
  }

  if (!items.length) return result("monthlyIncome", null, "not_found", { notes });
  const value = counted.length ? total(counted, (c) => c.value) : null;
  const status = conflict ? "conflict" : doubt || !counted.length ? "needs_review" : "confirmed";
  return result("monthlyIncome", value, status, { sources, notes });
}

/* ------------------------------- assets ------------------------------- */

function sameAccount(a, b) {
  if (a.number && b.number) return a.number === b.number;
  if (a.accountType !== b.accountType) return false;
  const p = nameTokens(a.label);
  const q = nameTokens(b.label);
  return p.join(" ") === q.join(" ");
}

// Tier 4: never counted, always listed.
const EXCLUDED = {
  irrevocable_trust: "Excluded: held in an irrevocable trust the resident does not control",
  owned_by_other: "Excluded: owned by someone else, so it is not the resident's asset",
  pledged_as_collateral: "Excluded: already pledged as collateral on a debt",
  ring_fenced: "Excluded: the family has set it aside (ring-fenced)",
};

/**
 * What an account is worth as cash, and why. Nothing here is a liquid / not liquid
 * switch: a slow asset still funds later months, so it counts at what is left
 * after tax, penalty or surrender charge. Defaults are stated in the text so a
 * reviewer can see them.
 */
function netWorth(a, settings) {
  const b = a.balance;
  const pct = (n) => `${Math.round(n * 1000) / 10}%`;
  if (a.accountType === "cd") {
    const months = a.termMonths != null && a.termMonths >= 12 ? 6 : 3;
    const penalty = a.penalty ?? (a.interestRate != null ? Math.round(b * (a.interestRate / 100) * (months / 12) * 100) / 100 : null);
    if (penalty == null) return { value: b, how: "counted in full; the early-withdrawal penalty is not stated" };
    return { value: Math.max(0, Math.round((b - penalty) * 100) / 100), how: `balance less an early-withdrawal penalty of ${money(penalty)}${a.penalty == null ? ` (${months} months' interest)` : ""}` };
  }
  if (a.accountType === "retirement") {
    const rate = settings.retirementTaxRate;
    if (!rate) return { value: b, how: "" };
    return { value: Math.round(b * (1 - rate) * 100) / 100, how: `balance less ${pct(rate)} income tax on withdrawal` };
  }
  if (a.accountType === "annuity") {
    if (a.annuityKind === "immediate") return { value: 0, how: "Not an asset: it is already paying out, so the payment belongs under Monthly income" };
    if (a.surrenderPercent != null) return { value: Math.round(b * (1 - a.surrenderPercent / 100) * 100) / 100, how: `balance less a ${a.surrenderPercent}% surrender charge` };
    return { value: b, how: "counted at its balance; the surrender terms are not stated" };
  }
  if (a.accountType === "life_insurance") {
    const loan = a.policyLoan || 0;
    return { value: Math.max(0, Math.round((b - loan) * 100) / 100), how: loan ? `cash surrender value less a ${money(loan)} policy loan` : "cash surrender value, not the face amount" };
  }
  return { value: b, how: "" };
}

function liquidAssets(docs, settings) {
  const items = [];
  const notes = [];
  for (const doc of docs) {
    for (const a of doc.evidence.assets) {
      items.push({ ...a, doc });
    }
  }
  if (!items.length) return result("liquidAssets", null, "not_found", { notes });
  items.sort((a, b) => Number(b.doc.check.useCurrent) - Number(a.doc.check.useCurrent) || time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective));

  const sources = [];
  const counted = [];
  let doubt = false;
  let conflict = false;
  for (const group of cluster(items, sameAccount)) {
    const lead = group[0]; // newest accepted statement for this account
    const rest = group.slice(1);
    for (const i of rest) sources.push(source(i, i.balance, false, `${i.label}: older or duplicate statement of the same account`));
    if (!lead.doc.check.useCurrent) {
      if (lead.doc.check.verdict === "needs_review") doubt = true;
      sources.push(source(lead, lead.balance, false, `${lead.label}: waiting: no accepted current statement`));
      continue;
    }
    if (rest.some((i) => i.doc.check.useCurrent && i.doc.check.date === lead.doc.check.date && !close(i.balance, lead.balance))) {
      conflict = true;
      notes.push(`Two statements dated ${lead.doc.check.date} show different balances for ${lead.label}.`);
    }
    // Excluded entirely, but always listed with the reason.
    const barred = EXCLUDED[lead.restriction] || (lead.liquidity === "illiquid" ? "Excluded: no way to turn it into cash" : null);
    if (barred) {
      sources.push(source(lead, lead.balance, false, `${lead.label}: ${barred}`));
      continue;
    }
    const worth = netWorth(lead, settings);
    if (worth.value === 0) {
      sources.push(source(lead, lead.balance, false, `${lead.label}: ${worth.how}`));
      continue;
    }
    if (lead.approximate) {
      doubt = true;
      notes.push(`${lead.label} is marked approximate.`);
    }
    if (DEDUPE && !lead.number && counted.some((c) => c.accountType === lead.accountType && close(c.balance, lead.balance) && (!c.institution || !lead.institution || c.institution === lead.institution))) {
      doubt = true;
      sources.push(source(lead, lead.balance, false, `${lead.label}: possible duplicate (no account number), not added`));
      continue;
    }
    counted.push({ ...lead, worth: worth.value });
    sources.push(source(lead, lead.balance, true, `${lead.label}${lead.number ? ` ····${lead.number}` : ""}${worth.how ? `: ${worth.how}` : ""}`, worth.value));
  }
  const value = counted.length ? Math.max(0, total(counted, (c) => c.worth)) : null;
  const status = conflict ? "conflict" : doubt || !counted.length ? "needs_review" : "confirmed";
  return result("liquidAssets", value, status, { sources, notes });
}

/* --------------------------------- LTC -------------------------------- */

const LTC_RANK = { paying: 3, approved: 2, exhausted: 3, policy_only: 1 };

function ltc(docs) {
  const items = docs.flatMap((doc) => doc.evidence.ltc.map((i) => ({ ...i, doc })));
  if (!items.length) return [result("monthlyLtcBenefit", null, "not_found"), result("ltcMonthsRemaining", null, "not_found")];
  items.sort((a, b) => Number(b.doc.check.useCurrent) - Number(a.doc.check.useCurrent) || LTC_RANK[b.status] - LTC_RANK[a.status] || time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective));

  const groups = cluster(items, (a, b) => {
    const p = nameTokens(a.carrier);
    const q = nameTokens(b.carrier);
    return !p.length || !q.length || p.some((t) => q.includes(t));
  });

  const sources = [];
  const notes = [];
  const counted = [];
  let doubt = false;
  const remaining = [];
  for (const group of groups) {
    const usable = group.filter((i) => i.doc.check.useCurrent);
    const lead = usable[0];
    if (!lead) {
      doubt = true;
      sources.push(source(group[0], group[0].paid ?? group[0].policy, false, "waiting: the document is not accepted"));
      continue;
    }
    const fill = (key) => lead[key] ?? usable.find((i) => i[key] != null)?.[key] ?? null;
    if (lead.status === "exhausted") {
      counted.push({ value: 0 });
      remaining.push(0);
      sources.push(source(lead, 0, true, "Benefit exhausted"));
      continue;
    }
    const paid = fill("paid");
    if (paid == null) {
      doubt = true;
      notes.push("Only policy coverage was found. Upload a claim approval or payment statement to confirm what is actually paid.");
      sources.push(source(lead, fill("policy"), false, "Policy maximum, not a payment"));
    } else {
      counted.push({ value: paid });
      sources.push(source(lead, paid, true, `${lead.carrier || "LTC insurer"}: benefit ${lead.status}`));
    }
    for (const i of group) if (i !== lead) sources.push(source(i, i.paid ?? i.policy, false, "Same policy, counted once"));

    const max = fill("lifetimeMax");
    const used = fill("used");
    const stated = fill("monthsStated");
    if (usable.some((i) => i.unlimited)) remaining.push("ongoing");
    else if (stated != null) remaining.push(stated);
    else if (max != null && used != null && (paid || fill("policy")) > 0) {
      remaining.push(Math.max(0, Math.floor((max - used) / (paid || fill("policy")))));
      notes.push(`Months remaining calculated as (${money(max)} − ${money(used)}) ÷ monthly benefit.`);
    } else remaining.push(null);
  }

  const value = counted.length ? total(counted, (c) => c.value) : null;
  const benefit = result("monthlyLtcBenefit", value, doubt || !counted.length ? "needs_review" : "confirmed", { sources, notes });

  let months;
  const known = remaining.filter((r) => typeof r === "number");
  if (!remaining.length || remaining.includes(null)) {
    months = result("ltcMonthsRemaining", null, "needs_review", { sources, notes: ["The remaining benefit period could not be determined. It is unknown, not ongoing."] });
  } else if (!known.length) {
    months = result("ltcMonthsRemaining", "ongoing", benefit.status, { sources, notes });
  } else {
    const several = remaining.length > 1;
    months = result("ltcMonthsRemaining", Math.min(...known), several ? "needs_review" : benefit.status, {
      sources,
      notes: several ? [...notes, "There are several policies; the shortest remaining period is shown."] : notes,
    });
  }
  return [benefit, months];
}

/* ----------------------------- home equity ---------------------------- */

function homeEquity(docs, settings) {
  const values = docs.flatMap((doc) => doc.evidence.property.map((i) => ({ ...i, doc })));
  const liens = docs.flatMap((doc) => doc.evidence.liens.map((i) => ({ ...i, doc })));
  const sales = docs.flatMap((doc) => doc.evidence.sale.map((i) => ({ ...i, doc })));
  const newest = (a, b) => Number(b.doc.check.useCurrent) - Number(a.doc.check.useCurrent) || time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective);
  values.sort((a, b) => Number(b.doc.check.useCurrent) - Number(a.doc.check.useCurrent) || Number(a.basis === "tax_assessed") - Number(b.basis === "tax_assessed") || newest(a, b));
  liens.sort(newest);

  const sources = [];
  const notes = [];
  let doubt = false;
  for (const s of sales) {
    doubt = true;
    sources.push(source(s, s.amount, false, "Net sale proceeds"));
    notes.push("A home sale document is present. If the home is sold, equity should be 0 and the proceeds should appear in a bank statement.");
  }

  const owed = [];
  for (const group of cluster(liens, (a, b) => (a.number && b.number ? a.number === b.number : nameTokens(a.label).join() === nameTokens(b.label).join()))) {
    const lead = group[0];
    if (lead.doc.check.useCurrent) {
      owed.push(lead);
      sources.push(source(lead, -lead.balance, true, `Loan on the home: ${lead.label}`));
    } else {
      doubt = true;
      sources.push(source(lead, -lead.balance, false, `${lead.label}: waiting: no accepted current statement`));
    }
  }

  const lead = values.find((v) => v.doc.check.useCurrent);
  if (!lead) {
    for (const v of values) sources.push(source(v, v.value, false, "Home value: waiting: the document is not accepted"));
    if (!values.length && !liens.length && !sales.length) return result("homeEquity", null, "not_found");
    if (!values.length) notes.push("No home value document. Equity cannot be calculated from loans alone.");
    return result("homeEquity", null, "needs_review", { sources, notes });
  }
  sources.unshift(source(lead, lead.value, true, `Home value (${lead.basis.replace("_", " ")})`));
  const addresses = unique(values.map((v) => nameTokens(v.address).slice(0, 2).join(" ")));
  if (addresses.length > 1) {
    doubt = true;
    notes.push("Valuations for more than one address were found; only one is used.");
  }
  if (lead.basis === "tax_assessed" || lead.basis === "other") {
    doubt = true;
    notes.push("The value is not a market valuation. Upload an appraisal or market estimate.");
  }
  if (!owed.length && !settings.noMortgageConfirmed) {
    doubt = true;
    notes.push("No mortgage statement was accepted. Upload it to work out home equity.");
  }
  const equity = (cents(lead.value) - owed.reduce((s, l) => s + cents(l.balance), 0)) / 100;
  if (equity < 0) notes.push("Loans exceed the home value; equity is shown as 0.");
  return result("homeEquity", Math.max(0, equity), doubt ? "needs_review" : "confirmed", { sources, notes });
}

/* -------------------------- responsible party ------------------------- */

function responsibleParty(docs, asOf) {
  const items = docs.flatMap((doc) => doc.evidence.commitment.map((i) => ({ ...i, doc })));
  if (!items.length) return result("responsibleParty", null, "not_found");
  items.sort((a, b) => time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective));
  const sources = [];
  const notes = [];
  const counted = [];
  const seen = [];
  let doubt = false;
  for (const i of items) {
    const signer = nameTokens(i.committer).sort().join(" ");
    if (signer && seen.includes(signer)) {
      sources.push(source(i, i.amount, false, "Older commitment from the same person"));
      continue;
    }
    if (i.end && i.end < asOf) {
      sources.push(source(i, i.amount, false, `Commitment ended ${iso(i.end)}`));
      continue;
    }
    if (!i.doc.check.useCurrent || !i.signed) {
      doubt = true;
      sources.push(source(i, i.amount, false, i.signed ? "waiting: the document is not accepted" : "Not signed"));
      continue;
    }
    seen.push(signer);
    counted.push(i);
    sources.push(source(i, i.amount, true, i.committer || "Commitment"));
  }
  const value = counted.length ? total(counted, (c) => c.amount) : null;
  return result("responsibleParty", value, doubt ? "needs_review" : counted.length ? "confirmed" : "not_found", { sources, notes });
}

/* ------------------------------ transfers ----------------------------- */

function coverage(docs, from, asOf) {
  const months = new Set();
  for (const doc of docs) {
    if (doc.type !== "bank_statement" || !doc.check.useHistory) continue;
    const { start, end, issued } = doc.check.dates;
    for (const k of monthKeys(start, end || issued)) if (k >= iso(from).slice(0, 7) && k <= iso(asOf).slice(0, 7)) months.add(k);
  }
  return months.size;
}

function transfers(docs, asOf, settings) {
  const from = monthsAgo(asOf, settings.lookbackMonths);
  const items = docs.flatMap((doc) => doc.evidence.transfers.map((i) => ({ ...i, doc })));
  const covered = coverage(docs, from, asOf);
  const complete = covered >= settings.lookbackMonths;
  const notes = [`Accepted bank statements cover ${Math.min(covered, settings.lookbackMonths)} of ${settings.lookbackMonths} look-back months.`];
  const sources = [];
  const counted = [];
  let doubt = !complete;

  const groups = cluster(items.sort((a, b) => Number(b.doc.check.useHistory) - Number(a.doc.check.useHistory)), (a, b) =>
    cents(a.amount) === cents(b.amount) && a.date && b.date && Math.abs(daysBetween(a.date, b.date)) <= 5);

  for (const group of groups) {
    const lead = group[0];
    const label = `${lead.date ? iso(lead.date) : "undated"} to ${lead.recipient || "unknown recipient"}`;
    for (const i of group.slice(1)) sources.push(source(i, i.amount, false, `${label}: same transfer, counted once`));
    if (lead.date && (lead.date < from || lead.date > asOf)) {
      sources.push(source(lead, lead.amount, false, `${label}: outside the look-back window`));
      continue;
    }
    if (!lead.date || !lead.doc.check.useHistory) {
      if (lead.doc.check.verdict !== "rejected") doubt = true;
      sources.push(source(lead, lead.amount, false, `${label}: ${lead.date ? "waiting: the document is not accepted" : "no date could be read"}`));
      continue;
    }
    const ambiguous = group.every((i) => i.ambiguous);
    if (ambiguous) doubt = true;
    counted.push(lead);
    sources.push(source(lead, lead.amount, true, `${label}${ambiguous ? " (purpose unclear: review)" : ""}`));
  }

  if (!counted.length) {
    if (!covered && !sources.length) return [result("recentTransfers", null, "not_found"), result("monthsSinceLargestTransfer", null, "not_found")];
    const note = complete && !doubt ? "No look-back transfers found." : "No transfers found in the months checked. This does not mean there were none.";
    const value = complete && !doubt ? 0 : null;
    const status = complete && !doubt ? "confirmed" : "needs_review";
    return [
      result("recentTransfers", value, status, { sources, notes: [...notes, note] }),
      result("monthsSinceLargestTransfer", complete && !doubt ? "none" : null, status, { sources, notes: [...notes, note] }),
    ];
  }
  const status = doubt ? "needs_review" : "confirmed";
  const largest = counted.reduce((a, b) => (b.amount > a.amount ? b : a));
  return [
    result("recentTransfers", total(counted, (c) => c.amount), status, { sources, notes }),
    result("monthsSinceLargestTransfer", Math.max(0, monthsBetween(largest.date, asOf)), status, {
      sources: sources.filter((s) => s.counted && s.docId === largest.doc.id),
      notes: [...notes, `Largest transfer: ${money(largest.amount)} on ${iso(largest.date)}, counted to ${iso(asOf)}.`],
    }),
  ];
}

/* ------------------------------ latest value -------------------------- */

/** Fields where the newest accepted document simply wins. */
function latest(key, docs, kind, pick) {
  const items = docs.flatMap((doc) => doc.evidence[kind].map((i) => ({ ...i, doc })));
  if (!items.length) return result(key, null, "not_found");
  items.sort((a, b) => Number(b.doc.check.useCurrent) - Number(a.doc.check.useCurrent) || time(b.doc.check.dates.effective) - time(a.doc.check.dates.effective));
  const lead = items[0];
  if (!lead.doc.check.useCurrent) {
    return result(key, null, "needs_review", { sources: items.map((i) => source(i, pick(i), false, "waiting: the document is not accepted")) });
  }
  const clash = items.some((i) => i !== lead && i.doc.check.useCurrent && i.doc.check.date === lead.doc.check.date && pick(i) !== pick(lead));
  const sources = items.map((i) => source(i, pick(i), i === lead, i === lead ? "Latest accepted document" : "Older"));
  return result(key, pick(lead), clash ? "conflict" : "confirmed", { sources, notes: clash ? ["Two documents with the same date disagree."] : [] });
}

function medicaid(docs) {
  const f = latest("medicaidStatus", docs, "medicaid", (i) => i.status);
  if (f.value === "denied") {
    return { ...f, value: "none", status: "needs_review", notes: ["The latest notice is a denial. Confirm the current status."] };
  }
  return f;
}

/* -------------------------------- manual ------------------------------ */

/** A staff entry replaces the calculated value, and says so. */
function applyManual(field, spec, raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return field;
  const text = String(raw).trim().toLowerCase();
  let value = null;
  if (spec.type === "status") value = MEDICAID_STATUSES.includes(text) ? text : null;
  else if (text === "ongoing" && field.key === "ltcMonthsRemaining") value = "ongoing";
  else if (text === "none" && field.key === "monthsSinceLargestTransfer") value = "none";
  else {
    const n = Number(text.replace(/[$,\s]/g, ""));
    const min = field.key === "plannedLengthOfStay" ? 1 : 0;
    if (Number.isFinite(n) && n >= min) value = spec.type === "money" ? cents(n) / 100 : Number.isInteger(n) ? n : null;
  }
  if (value === null) return { ...field, notes: [...field.notes, `The manual entry "${raw}" could not be understood and was ignored.`] };
  const was = field.value === null ? "nothing" : field.value;
  return { ...field, value, status: "manual", notes: [...field.notes, `Entered by staff. The documents gave: ${was}.`] };
}

/* --------------------------------- main ------------------------------- */

const SETTLED = new Set(["confirmed", "manual"]);

function buildProfile(fields) {
  const profile = {};
  const unresolved = [];
  for (const f of fields) {
    const spec = FIELDS.find((s) => s.key === f.key);
    const usable = SETTLED.has(f.status);
    if (!usable) unresolved.push(spec.label);
    let v = usable ? f.value : null;
    if (v === "ongoing" || v === "none") v = spec.type === "status" ? v : null;
    profile[spec.profile] = v !== null && spec.type === "money" ? cents(v) : v;
  }
  return { ready: !unresolved.length, unresolved, values: profile };
}

function cleanSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS };
  if (input.incomeBasis === "net" || input.incomeBasis === "gross") s.incomeBasis = input.incomeBasis;
  const rate = Number(input.retirementTaxRate);
  if (Number.isFinite(rate) && rate >= 0 && rate <= 0.6) s.retirementTaxRate = rate;
  for (const k of ["noMortgageConfirmed"]) if (typeof input[k] === "boolean") s[k] = input[k];
  for (const [k, max] of [["maxStatementAgeDays", 3650], ["lookbackMonths", 120]]) {
    const n = Number(input[k]);
    if (Number.isInteger(n) && n > 0 && n <= max) s[k] = n;
  }
  return s;
}

/**
 * @param {{case?: object, files?: object[], reviews?: object, manual?: object}} input
 *   files: [{ id, result }] where result is what the pipeline returned for one upload
 */
function evaluateCase(input = {}) {
  const info = input.case || {};
  const asOf = parseDate(info.asOfDate) || parseDate(new Date().toISOString().slice(0, 10));
  const settings = cleanSettings(info.settings);
  const reviews = input.reviews || {};

  const docs = [];
  for (const file of Array.isArray(input.files) ? input.files : []) {
    const r = file?.result || {};
    const parts = r.documents?.length ? r.documents : [{ index: 0, status: r.status === "rejected" ? "rejected" : "error", label: "File not processed", message: r.message, pages: [] }];
    for (const d of parts) {
      const id = `${file.id}#${d.index ?? 0}`;
      const check = checkDocument(d, asOf, settings, reviews[id]);
      const evidence = applyEdits(collect(d.document_type, d.status === "ok" ? d.data || {} : {}), d.figureEdits || {});
      if (input.selection) {
        // Only the lines the reviewer confirmed take part; everything else is left out.
        const keep = new Set(input.selection[id] || []);
        for (const kind of Object.keys(evidence)) evidence[kind] = evidence[kind].filter((i) => keep.has(i.ref));
      }
      const feeds = templates.get(d.document_type)?.feeds || [];
      docs.push({ id, filename: r.filename || file.id, label: d.label || d.document_type, type: d.document_type, pages: d.pages || [], feeds, check, evidence, canApprove: d.status === "ok" });
    }
  }

  // Excluded documents contribute nothing at all, not even a pending line.
  const live = docs.filter((d) => !d.check.excluded);
  const calculated = [
    monthlyIncome(live, settings),
    liquidAssets(live, settings),
    ...ltc(live),
    homeEquity(live, settings),
    responsibleParty(live, asOf),
    ...transfers(live, asOf, settings),
    latest("plannedLengthOfStay", live, "stay", (i) => i.months),
    medicaid(live),
  ];
  const fields = FIELDS.map((spec) => {
    const f = calculated.find((c) => c.key === spec.key);
    return { ...applyManual(f, spec, input.manual?.[spec.key]), label: spec.label, type: spec.type, proof: spec.proof };
  });

  return {
    case: { asOfDate: iso(asOf), settings },
    fields,
    profile: buildProfile(fields),
    documents: docs.map((d) => ({
      id: d.id, filename: d.filename, label: d.label, type: d.type, pages: d.pages, feeds: d.feeds, canApprove: d.canApprove,
      verdict: d.check.verdict, reasons: d.check.reasons, checks: d.check.checks, date: d.check.date,
    })),
  };
}

module.exports = { evaluateCase };

"use strict";

/**
 * A reviewer's corrections to the values read from one document. Each value has a
 * reference like "income.0". Corrections are applied before the totals are worked
 * out, and the value the AI read is kept for the record.
 */

const STATUSES = ["none", "pending", "enrolled", "spend_down", "denied"];
const amount = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null);

// For each kind of value: where it lives, and what a valid correction looks like.
const KINDS = {
  income: { read: (i) => i.gross ?? i.net, write: (i, v) => { i.gross = v; i.net = v; i.amount = v; }, clean: amount },
  assets: { read: (i) => i.balance, write: (i, v) => (i.balance = v), clean: amount },
  transfers: { read: (i) => i.amount, write: (i, v) => (i.amount = v), clean: amount },
  ltc: { read: (i) => i.paid ?? i.policy, write: (i, v) => (i[i.paid != null ? "paid" : "policy"] = v), clean: amount },
  property: { read: (i) => i.value, write: (i, v) => (i.value = v), clean: amount },
  liens: { read: (i) => i.balance, write: (i, v) => (i.balance = v), clean: amount },
  sale: { read: (i) => i.amount, write: (i, v) => (i.amount = v), clean: amount },
  commitment: { read: (i) => i.amount, write: (i, v) => (i.amount = v), clean: amount },
  medicaid: { read: (i) => i.status, write: (i, v) => (i.status = v), clean: (v) => (STATUSES.includes(v) ? v : null) },
  stay: { read: (i) => i.months, write: (i, v) => (i.months = v), clean: (v) => (Number.isInteger(v) && v > 0 ? v : null) },
};

/** Number every value and apply the corrections. Changes `evidence` in place. */
function applyEdits(evidence, edits = {}) {
  for (const [kind, spec] of Object.entries(KINDS)) {
    (evidence[kind] || []).forEach((item, i) => {
      item.ref = `${kind}.${i}`;
      const value = Object.hasOwn(edits, item.ref) ? spec.clean(edits[item.ref]) : null;
      if (value === null) return;
      item.edited = true;
      item.original = spec.read(item);
      spec.write(item, value);
    });
  }
  return evidence;
}

module.exports = { applyEdits };

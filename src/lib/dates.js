"use strict";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function make(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

/**
 * Dates as printed or ISO. Slashed dates are read month first (US) unless the
 * first number cannot be a month. Returns null rather than guessing.
 */
function parseDate(value) {
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return make(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return +m[1] > 12 ? make(y, +m[2], +m[1]) : make(y, +m[1], +m[2]);
  }
  m = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s);
  if (m && MONTHS.includes(m[1])) return make(+m[3], MONTHS.indexOf(m[1]) + 1, +m[2]);
  m = /^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})$/.exec(s);
  if (m && MONTHS.includes(m[2])) return make(+m[3], MONTHS.indexOf(m[2]) + 1, +m[1]);
  return null;
}

const iso = (d) => (d ? d.toISOString().slice(0, 10) : null);
const daysBetween = (a, b) => Math.round((b - a) / 86400000);

/** Whole months from a to b. */
function monthsBetween(a, b) {
  const n = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  return b.getUTCDate() < a.getUTCDate() ? n - 1 : n;
}

function monthsAgo(date, n) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - n, date.getUTCDate()));
}

/** "YYYY-MM" keys touched by a period. */
function monthKeys(start, end) {
  const keys = [];
  if (!end) return keys;
  // A period that starts late in a month does not really cover it.
  let from = start || end;
  if (from.getUTCDate() > 15 && from < end) from = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  for (let d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)); d <= end && keys.length < 600; d.setUTCMonth(d.getUTCMonth() + 1)) {
    keys.push(iso(d).slice(0, 7));
  }
  return keys;
}

module.exports = { parseDate, iso, daysBetween, monthsBetween, monthsAgo, monthKeys };

"use strict";

/* No framework. All document text goes through textContent (see h()), so
   nothing in a document can inject markup. */

const $ = (s) => document.querySelector(s);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const state = {
  status: null,
  files: [], // { id, name, url, stage, result }
  decisions: {}, // documentId -> "approve" | "reject"
  manual: {},
  rules: null, // the settings the figures were calculated with
  draft: null, // settings being edited, applied by "Re-analyze"
  ageDraft: {}, // documentId -> days being typed
  base: null, // what the rules say on their own
  current: null, // with the reviewer's decisions and entries
  tab: null,
  final: null, // { status, at }
  note: "",
  error: null,
  open: new Set(),
  seq: 0,
  evalSeq: 0,
  queue: Promise.resolve(),
};

const STAGES = { waiting: 4, check: 15, ocr: 35, classify: 60, extract: 80, validate: 92 };
const STAGE_TEXT = { waiting: "Waiting", check: "Checking file", ocr: "Reading", classify: "Identifying", extract: "Extracting", validate: "Validating" };

const VALIDATION = {
  accepted: ["good", "Passed"],
  needs_review: ["warn", "Needs attention"],
  rejected: ["bad", "Failed"],
  not_relevant: ["bad", "Invalid document"],
  error: ["bad", "Not processed"],
};
const FIELD = {
  confirmed: ["good", "Confirmed"], manual: ["info", "Entered by you"], needs_review: ["warn", "Needs review"],
  conflict: ["bad", "Conflict"], not_found: ["mute", "Not found"],
};
const GROUPS = [
  ["Income and support", ["monthlyIncome", "responsibleParty", "monthlyLtcBenefit", "ltcMonthsRemaining"]],
  ["Assets", ["liquidAssets", "homeEquity"]],
  ["Medicaid", ["recentTransfers", "monthsSinceLargestTransfer", "medicaidStatus"]],
  ["Care", ["plannedLengthOfStay"]],
];
const MONEY_FIELDS = new Set(["monthlyIncome", "liquidAssets", "monthlyLtcBenefit", "homeEquity", "responsibleParty", "recentTransfers"]);

const pill = ([tone, text]) => h("span", { class: `pill ${tone}` }, text);

function shown(key, value) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") {
    return MONEY_FIELDS.has(key) ? `${value < 0 ? "−" : ""}$${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : String(value);
  }
  const t = String(value).replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/* ───────────────────────── upload ───────────────────────── */

function problem(msg) {
  const p = $("#problem");
  p.hidden = !msg;
  p.textContent = msg || "";
}

const MAX_FILES = () => state.status?.limits.maxFiles ?? 10;

function full() {
  if (state.files.length < MAX_FILES()) return false;
  problem(`Limit reached: ${MAX_FILES()} documents.`);
  return true;
}

function accept(file) {
  if (full()) return;
  const max = state.status?.limits.maxMbPerFile ?? 25;
  if (file.size > max * 1048576) return problem(`${file.name} is larger than the ${max} MB limit.`);
  const body = new FormData();
  body.append("file", file);
  addFile(file.name, URL.createObjectURL(file), "/api/analyze", body);
}

function addSample(value) {
  const sample = state.status?.samples[Number(value)];
  if (!sample) return;
  const path = `${sample.set}/${encodeURIComponent(sample.name)}`;
  if (state.files.some((f) => f.url === `/api/sample/${path}`)) return problem(`${sample.name} is already added.`);
  problem(null);
  if (full()) return;
  addFile(sample.name, `/api/sample/${path}`, `/api/analyze-sample/${path}`, null);
}

function addFile(name, url, endpoint, body) {
  const entry = { id: `f${++state.seq}`, name, url, endpoint, file: body?.get("file") || null, stage: "waiting", result: null };
  state.files.push(entry);
  caseChanged();
  render();
  state.queue = state.queue.then(() => analyse(entry, endpoint, body)); // one at a time
}

/** Send a file for analysis, report each stage, return the result. */
async function request(endpoint, body, onStage) {
  const res = await fetch(endpoint, { method: "POST", body });
  if (!(res.headers.get("content-type") || "").includes("ndjson")) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error || `Request failed (${res.status}).`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let result = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.stage) onStage(msg.stage);
      if (msg.result) result = msg.result;
    }
  }
  if (!result) throw new Error("The server closed the connection before finishing.");
  return result;
}

async function analyse(entry, endpoint, body) {
  if (!state.files.includes(entry)) return; // removed while waiting
  try {
    entry.result = await request(endpoint, body, (stage) => { entry.stage = stage; renderQueue(); });
  } catch (e) {
    entry.result = { filename: entry.name, status: "error", message: e.message, documents: [] };
  }
  entry.stage = null;
  renderQueue();
  await evaluate();
}

/** Have the AI read one document again: as a new category, or as it is with the reviewer's age limit. */
function readAgain(d, { category, maxAgeDays }) {
  const [fileId, index] = d.id.split("#");
  const entry = state.files.find((f) => f.id === fileId);
  if (!entry) return;
  entry.rereading = d.id;
  entry.categoryError = null;
  caseChanged();
  render();
  state.queue = state.queue.then(async () => {
    try {
      const body = new FormData();
      if (entry.file) body.append("file", entry.file);
      body.append("only", JSON.stringify({ ...(category ? { category } : { type: d.documentType }), pages: d.pages }));
      const result = await request(entry.endpoint, body, () => {});
      const fresh = result.documents?.[0];
      if (!fresh || fresh.status === "error") throw new Error(fresh?.message || result.message || "The document could not be read again.");
      const at = entry.result.documents.findIndex((x) => x.index === Number(index));
      const old = entry.result.documents[at];
      entry.result.documents[at] = {
        ...fresh,
        index: old.index,
        reviewerCategory: category || old.reviewerCategory,
        maxAgeDays: category ? undefined : maxAgeDays, // a new category starts with its own rule
        gate: { ...fresh.gate, summary: old.gate?.summary || null, category: old.gate?.category || null },
      };
      entry.result.status = entry.result.documents.some((x) => x.status === "ok") ? "ok" : fresh.status;
      delete state.decisions[d.id]; // it is a different reading: decide again
      delete state.ageDraft[d.id];
    } catch (e) {
      entry.categoryError = { id: d.id, message: e.message };
    }
    entry.rereading = null;
    await evaluate();
  });
}

function removeFile(id) {
  const i = state.files.findIndex((f) => f.id === id);
  if (i < 0) return;
  const [gone] = state.files.splice(i, 1);
  if (gone.url.startsWith("blob:")) URL.revokeObjectURL(gone.url);
  for (const key of Object.keys(state.decisions)) if (key.startsWith(`${id}#`)) delete state.decisions[key];
  caseChanged();
  render();
  evaluate();
}

/* ───────────────────────── evaluation ───────────────────────── */

/** Anything that can change a figure withdraws an earlier final decision. */
function caseChanged() {
  state.final = null;
}

function today() {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const defaultRules = () => ({ asOfDate: today(), incomeBasis: "gross", maxStatementAgeDays: 90, lookbackMonths: 60 });

async function post(body) {
  const res = await fetch("/api/evaluate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status}).`);
  return json;
}

async function evaluate() {
  const mine = ++state.evalSeq;
  const analyses = state.files.filter((f) => f.result).map((f) => ({ id: f.id, result: f.result }));
  try {
    const { asOfDate, ...settings } = state.rules;
    const common = { analyses, asOfDate, settings };
    const base = await post(common);
    // If a document's result changed, the earlier decision on it no longer applies.
    for (const d of base.documents) {
      const before = state.base?.documents.find((x) => x.id === d.id);
      if (before && before.decision !== d.decision) delete state.decisions[d.id];
    }
    // A document that passed already counts, so approving it needs no override.
    // Overriding would also force an old statement's balance to count as current.
    const reviews = {};
    for (const d of base.documents) {
      const mineDecision = state.decisions[d.id];
      if (mineDecision === "reject") reviews[d.id] = "exclude";
      else if (mineDecision === "approve" && d.decision !== "accepted") reviews[d.id] = "approve";
    }
    const current = await post({ ...common, reviews, manual: state.manual });
    if (mine !== state.evalSeq) return; // a newer request is on its way
    Object.assign(state, { base, current, error: null });
  } catch (e) {
    if (mine !== state.evalSeq) return;
    state.error = e.message;
  }
  render();
}

function decide(id, value) {
  if (state.decisions[id] === value) delete state.decisions[id];
  else {
    state.decisions[id] = value;
    // move on to the next document still waiting for a decision
    const docs = state.base.documents;
    const at = docs.findIndex((d) => d.id === id);
    const next = [...docs.slice(at + 1), ...docs.slice(0, at)].find((d) => d.extractedFields && !state.decisions[d.id]);
    if (next) state.tab = next.id;
  }
  caseChanged();
  evaluate();
}

const busy = () => state.files.some((f) => !f.result || f.rereading);
const draftChanged = () => JSON.stringify(state.draft) !== JSON.stringify(state.rules);
const decidable = () => (state.base?.documents || []).filter((d) => d.extractedFields);
// Only passed documents must be decided; others count only if approved.
const waiting = () => decidable().filter((d) => d.decision === "accepted" && !state.decisions[d.id]);
const anyApproved = () => decidable().some((d) => state.decisions[d.id] === "approve");

/* ───────────────────────── rendering ───────────────────────── */

const isSupporting = (result) => result?.status === "not_relevant" && result.documents?.every((d) => d.document_type === "power_of_attorney");

function renderQueue() {
  $("#queue").replaceChildren(...state.files.map((f) => {
    const done = Boolean(f.result);
    const failed = done && !isSupporting(f.result) && ["error", "rejected", "unreadable", "not_relevant", "not_financial"].includes(f.result.status);
    return h("li", { class: done ? (failed ? "failed" : "done") : "" },
      h("div", { class: "queue-row" },
        h("span", { class: "queue-name", title: f.name }, f.name),
        h("span", { class: "queue-stage" }, done ? (isSupporting(f.result) ? "Supporting document" : !failed ? "Processed" : f.result.status === "error" ? "Not processed" : "Invalid document") : STAGE_TEXT[f.stage] || "Working"),
        h("button", { class: "icon-btn", type: "button", "aria-label": `Remove ${f.name}`, title: "Remove", onclick: () => removeFile(f.id) }, "×")),
      !done && h("div", { class: "bar" }, h("i", { style: `width:${STAGES[f.stage] || 10}%` })));
  }));
}

function viewDocument(fileId) {
  const f = state.files.find((x) => x.id === fileId);
  if (!f) return;
  const ext = (f.name.split(".").pop() || "").toLowerCase();
  let body;
  if (["png", "jpg", "jpeg", "bmp"].includes(ext)) body = h("img", { src: f.url, alt: f.name });
  // sandbox="" for HTML: no scripts, no same-origin access.
  else if (ext === "pdf") body = h("iframe", { src: f.url, title: f.name });
  else if (ext === "html" || ext === "htm") body = h("iframe", { src: f.url, title: f.name, sandbox: "" });
  else body = h("p", { class: "no-preview" }, "This file type cannot be previewed in the browser.");
  $("#viewerName").textContent = f.name;
  $("#viewerOpen").href = f.url;
  $("#viewerBody").replaceChildren(body);
  $("#viewer").showModal();
}

function remember(key) {
  return { open: state.open.has(key), ontoggle: (e) => (e.target.open ? state.open.add(key) : state.open.delete(key)) };
}

/** What this document says about each qualification field, each value listed once. */
function figuresOf(docId) {
  const out = [];
  const seen = new Set();
  for (const [key, f] of Object.entries(state.base.qualification.fields)) {
    for (const s of f.sources) {
      if (s.documentId !== docId || seen.has(s.ref)) continue;
      seen.add(s.ref);
      out.push({ key, label: f.label, ...s });
    }
  }
  return out;
}

/** Keep (or, with null, remove) a reviewer's correction and recalculate. */
function setFigure(d, ref, value) {
  const [fileId, index] = d.id.split("#");
  const doc = state.files.find((f) => f.id === fileId)?.result.documents.find((x) => x.index === Number(index));
  if (!doc) return;
  const edits = { ...doc.figureEdits };
  if (value === null) delete edits[ref];
  else edits[ref] = value;
  doc.figureEdits = Object.keys(edits).length ? edits : undefined;
  caseChanged();
  evaluate();
}

const STATUS_OPTIONS = [["none", "None"], ["pending", "Pending"], ["enrolled", "Enrolled"], ["spend_down", "Spend down"], ["denied", "Denied"]];

/** One line of the working. Used by "View working" and by each document's figures. */
function workingLine(key, s) {
  return `${s.counted ? "Counted" : "Not counted"}: ${shown(key, s.amount)} · ${s.note || ""} (${s.filename})${s.edited ? " · edited by reviewer" : ""}`;
}

/** The working for one figure as it stands now, with the notes that apply to it. */
function workingFor(d, f) {
  const field = state.current.qualification.fields[f.key];
  const lines = state.current.qualification.fields[f.key].sources.filter((s) => s.documentId === d.id && s.ref === f.ref);
  if (state.decisions[d.id] === "reject" || !lines.length) {
    const note = state.decisions[d.id] === "reject" ? "You rejected this document" : "Not used";
    return { counted: false, line: workingLine(f.key, { ...f, counted: false, note }), notes: [] };
  }
  const now = lines.find((s) => s.counted) || lines[0];
  // A note that names another source belongs to that source, not to this one.
  const name = (s) => (s.note || "").split(": ")[0];
  const others = field.sources.map(name).filter((n) => n && n !== name(now));
  const notes = field.notes.filter((n) => (name(now) && n.includes(name(now))) || !others.some((o) => n.includes(o)));
  // "waiting" alone does not say why, so add the document's own reason.
  if (!now.counted && /waiting/.test(now.note || "") && d.reasons[0]) notes.unshift(d.reasons[0]);
  return { counted: now.counted, line: workingLine(f.key, now), notes };
}

/** One editable value: what is shown is what the totals use. */
function figureRow(d, f) {
  const kind = f.ref.split(".")[0];
  const attrs = { "aria-label": `${f.label}: ${f.note || ""}`, "data-key": `figure:${d.id}:${f.ref}` };
  // Loans are listed as negative in the working; the box holds the amount owed.
  const now = typeof f.amount === "number" ? Math.abs(f.amount) : f.amount;
  const was = typeof f.originalAmount === "number" ? Math.abs(f.originalAmount) : f.originalAmount;
  let input;
  if (kind === "medicaid") {
    input = h("select", { ...attrs, onchange: (e) => setFigure(d, f.ref, e.target.value) },
      ...STATUS_OPTIONS.map(([v, t]) => h("option", { value: v, selected: now === v }, t)));
  } else {
    const text = typeof now !== "number" ? "" : kind === "stay" ? String(now) : now.toFixed(2);
    input = h("input", { ...attrs, inputmode: "decimal", value: text, placeholder: "Not read", onchange: (e) => {
      const raw = e.target.value.replace(/[$,\s]/g, "");
      if (raw === "") return setFigure(d, f.ref, null); // empty goes back to what was read
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || (kind === "stay" && (!Number.isInteger(n) || n === 0))) {
        e.target.value = text;
        return problem("Enter a number that is zero or more.");
      }
      problem(null);
      setFigure(d, f.ref, n);
    } });
  }
  const working = workingFor(d, f);
  return h("tr", { class: working.counted ? "" : "off" },
    h("td", {}, f.label),
    h("td", { class: "num" }, kind === "stay" || kind === "medicaid" ? null : "$ ", input),
    h("td", { class: "why" },
      h("p", { class: working.counted ? "line counted" : "line" }, working.line),
      ...working.notes.map((n) => h("p", { class: "note" }, n)),
      f.edited ? h("div", { class: "edited" },
        `Edited · was ${was === null ? "blank" : shown(f.key, was)} `,
        h("button", { class: "link", type: "button", onclick: () => setFigure(d, f.ref, null) }, "Undo")) : null));
}

function tabState(d) {
  const mine = state.decisions[d.id];
  if (mine === "approve") return ["good", "✓"];
  if (mine === "reject") return ["bad", "✕"];
  if (d.decision === "not_relevant" && d.category === "power_of_attorney") return ["mute", "•"];
  return [VALIDATION[d.decision][0], "•"];
}

const INVALID_WHY = {
  encrypted: "password-protected", corrupt: "damaged file", too_large: "file too large",
  empty_file: "empty file", unsupported_type: "unsupported format",
};

const row = (name, ...value) => h("div", { class: "row" }, h("dt", {}, name), h("dd", {}, ...value));

/** The category, which a reviewer can correct. Changing it reads the document again. */
function categoryRow(d) {
  const [fileId] = d.id.split("#");
  const entry = state.files.find((f) => f.id === fileId);
  // A file that never opened or could not be processed has nothing to re-read.
  if (!entry?.result?.documents?.length || d.decision === "error") return null;
  return row("Category",
    h("select", { class: "category", "aria-label": "Document category", "data-key": `category:${d.id}`, disabled: Boolean(entry.rereading), onchange: (e) => readAgain(d, { category: e.target.value }) },
      ...(state.status?.categories || []).map((c) => h("option", { value: c.key, selected: c.key === d.category }, c.label))),
    h("span", { class: "muted small" },
      entry.rereading === d.id ? " Reading again…" : d.categorySetByReviewer ? " Changed by reviewer" : " Change if incorrect"),
    entry.categoryError?.id === d.id ? h("p", { class: "callout bad" }, entry.categoryError.message) : null);
}

/** Only the age rule for this document, which the reviewer may change. */
function ageRow(d) {
  const [fileId] = d.id.split("#");
  const entry = state.files.find((f) => f.id === fileId);
  const rule = (state.status?.ageRules || []).find((r) => r.types.includes(d.documentType));
  if (!entry || !rule) return null;
  const own = d.customAgeLimitDays;
  const standard = { setting: state.rules.maxStatementAgeDays, one_year: 365, six_months: 180 }[rule.key];
  const text = own ? `Within ${own} days (your limit)` :
    standard ? `Must be dated within ${standard} days` :
    rule.key === "this_year" ? "Must be this year's" :
    rule.key === "tax_year" ? "Must be for last year or newer" : "No age limit";
  const value = state.ageDraft[d.id] ?? own ?? standard ?? "";
  const run = () => {
    const days = Math.floor(Number(state.ageDraft[d.id] ?? own)); // untouched box keeps the current rule
    readAgain(d, { maxAgeDays: days > 0 ? days : undefined });
  };
  return row("Age rule",
    h("p", {}, text),
    h("div", { class: "age-edit" },
      h("label", {}, "Limit (days)",
        h("input", { type: "number", min: "1", value: String(value), placeholder: "Standard", "data-key": `age:${d.id}`, oninput: (e) => (state.ageDraft[d.id] = e.target.value) })),
      h("button", { class: "btn", type: "button", "data-key": `reread:${d.id}`, disabled: Boolean(entry.rereading), onclick: run }, entry.rereading === d.id ? "Reading again…" : "Re-analyze with AI")));
}

/** Nothing was extracted: say so in a few words. */
function invalidPanel(d) {
  const file = state.files.find((f) => f.id === d.id.split("#")[0]);
  const supporting = d.decision === "not_relevant" && d.category === "power_of_attorney";
  const why = INVALID_WHY[file?.result?.code] ||
    (d.decision === "not_relevant" ? "" : d.decision === "needs_review" ? "could not be identified" : "unreadable");
  const failed = d.decision === "error";
  return h("div", { class: "panel", role: "tabpanel" },
    h("div", { class: "panel-head" },
      h("div", {},
        h("h3", {}, failed ? "Not processed" : supporting ? "Supporting document" : "Invalid document"),
        h("p", {}, [d.filename, supporting ? "no qualification figures" : d.documentLabel !== "Unknown document" && d.documentLabel, !failed && !supporting && why].filter(Boolean).join(" · "))),
      h("span", { class: "grow" }),
      h("button", { class: "btn", type: "button", onclick: () => viewDocument(d.id.split("#")[0]) }, "View original")),
    failed ? h("p", { class: "callout bad" }, d.reasons[0] || "A service failed. Remove the file and upload it again.") : null,
    h("dl", {}, categoryRow(d)));
}

function documentPanel(d) {
  if (!d.extractedFields) return invalidPanel(d);
  const figures = figuresOf(d.id);
  const types = state.status?.documentTypes || [];
  const feeds = types.find((t) => t.type === d.documentType)?.feeds || [];
  const categories = [...new Set(figures.map((f) => f.label))];
  if (!categories.length) {
    categories.push(...feeds.map((k) => state.base.qualification.fields[k]?.label).filter(Boolean));
  }
  const mine = state.decisions[d.id];

  return h("div", { class: "panel", role: "tabpanel" },
    h("div", { class: "panel-head" },
      h("div", {},
        h("h3", {}, d.documentLabel || "Unknown document"),
        h("p", {}, [d.filename, d.pages.length && `page ${d.pages.join(", ")}`, d.documentDate && `dated ${d.documentDate}`].filter(Boolean).join(" · "))),
      h("span", { class: "grow" }),
      h("button", { class: "btn", type: "button", onclick: () => viewDocument(d.id.split("#")[0]) }, "View original")),
    h("dl", {},
      row("Validation", pill(VALIDATION[d.decision]),
        h("span", { class: "checks" }, ...d.checks.map((c) => h("span", { class: `check ${c.ok ? "good" : "warn"}`, title: c.detail }, `${c.ok ? "✓" : "!"} ${c.name}`)))),
      categoryRow(d),
      row("Used for", categories.length ? h("span", { class: "checks" }, ...categories.map((c) => h("span", { class: "tag" }, c))) : "None"),
      row("Summary", h("p", {}, d.summary)),
      row("Figures", figures.length
        ? h("table", { class: "figures" }, h("tbody", {}, ...figures.map((f) => figureRow(d, f))))
        : h("span", { class: "muted" }, "No qualification figures.")),
      ageRow(d)),
    d.reasons.length && d.decision !== "accepted" ? h("ul", { class: "reasons" }, ...d.reasons.map((r) => h("li", {}, r))) : null,
    d.warnings.map((w) => h("p", { class: "callout warn" }, w)),
    h("div", { class: "actions" },
      h("span", { class: "muted" },
        mine === "approve" ? "Approved" : mine === "reject" ? "Rejected" :
        d.decision === "accepted" ? "Waiting for your decision" : "Not counted unless approved"),
      h("span", { class: "grow" }),
      h("button", { class: `btn approve${mine === "approve" ? " on" : ""}`, type: "button", "data-key": `approve:${d.id}`, "aria-pressed": String(mine === "approve"), onclick: () => decide(d.id, "approve") },
        d.decision === "accepted" ? "Approve" : "Approve anyway"),
      h("button", { class: `btn reject${mine === "reject" ? " on" : ""}`, type: "button", "data-key": `reject:${d.id}`, "aria-pressed": String(mine === "reject"), onclick: () => decide(d.id, "reject") }, "Reject")));
}

function renderReview() {
  const root = $("#review");
  const docs = state.base?.documents || [];
  if (!docs.length) return root.replaceChildren();
  if (!docs.some((d) => d.id === state.tab)) state.tab = (waiting()[0] || docs[0]).id;
  const left = waiting().length;
  root.replaceChildren(
    h("div", { class: "section-head" },
      h("h2", {}, "Review documents"),
      h("span", { class: "muted" }, left ? `${left} waiting for your decision` : "All passed documents decided"),
      h("span", { class: "grow" }),
      left > 0 &&
        h("button", { class: "btn", type: "button", onclick: () => {
          for (const d of waiting()) state.decisions[d.id] = "approve";
          caseChanged();
          evaluate();
        } }, "Approve all that passed")),
    h("div", { class: "card" },
      h("div", { class: "tabs", role: "tablist" }, ...docs.map((d) => {
        const [tone, mark] = tabState(d);
        return h("button", { class: `tab${d.id === state.tab ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(d.id === state.tab), "data-key": `tab:${d.id}`, onclick: () => { state.tab = d.id; render(); } },
          h("span", { class: `mark ${tone}` }, mark), h("span", { class: "tab-name" }, d.filename), h("small", {}, d.category === "other" ? d.documentLabel || "Other document" : d.categoryLabel));
      })),
      documentPanel(docs.find((d) => d.id === state.tab))));
}

function manualInput(key, label) {
  const onchange = (e) => { state.manual[key] = e.target.value; caseChanged(); evaluate(); };
  const attrs = { "aria-label": `Enter ${label}`, "data-key": `manual:${key}`, onchange };
  const now = state.manual[key] || "";
  if (key === "medicaidStatus") {
    return h("select", attrs, ...[["", "Enter manually…"], ["none", "None"], ["pending", "Pending"], ["enrolled", "Enrolled"], ["spend_down", "Spend down"]]
      .map(([v, t]) => h("option", { value: v, selected: now === v }, t)));
  }
  const hint = key === "ltcMonthsRemaining" ? "Number or ongoing" : key === "monthsSinceLargestTransfer" ? "Enter a number or none" : "Enter manually";
  return h("input", { ...attrs, placeholder: hint, value: now });
}

function fieldRow(key) {
  const f = state.current.qualification.fields[key];
  const proof = state.status?.fields.find((x) => x.key === key)?.proof;
  return h("tr", { class: FIELD[f.status][0] },
    h("th", { scope: "row" }, f.label),
    h("td", { class: `value${f.value === null ? " none" : ""}` }, shown(key, f.value)),
    h("td", {}, pill(FIELD[f.status])),
    h("td", { class: "how" },
      f.status === "not_found" ? h("span", { class: "muted small" }, `Needs: ${proof}`) : null,
      (f.sources.length || f.notes.length) ? h("details", remember(`why:${key}`),
        h("summary", {}, "View working"),
        h("ul", {},
          ...f.sources.map((s) => h("li", { class: s.counted ? "" : "off" }, workingLine(key, s))),
          ...f.notes.map((n) => h("li", {}, n)))) : null),
    h("td", { class: "entry" }, manualInput(key, f.label)));
}

const settledCount = () => Object.values(state.current?.qualification.fields || {}).filter((f) => f.status === "confirmed" || f.status === "manual").length;

function renderQualification() {
  const root = $("#qualification");
  if (!state.current?.documents.length) return root.replaceChildren();
  const done = settledCount();
  const left = waiting().length;
  root.replaceChildren(
    h("div", { class: "section-head" },
      h("h2", {}, "Qualification fields"),
      h("span", { class: "muted" }, left ? "Proposed figures until the passed documents are decided" : "Based on your decisions"),
      h("span", { class: "grow" }),
      h("div", { class: "meter", role: "img", "aria-label": `${done} of 10 fields settled` },
        h("div", { class: "bar" }, h("i", { style: `width:${done * 10}%` })), h("b", {}, `${done}/10`))),
    h("div", { class: "card table-wrap" },
      h("table", { class: "fields" },
        h("thead", {}, h("tr", {}, ...["Field", "Value", "Status", "Details", "Manual entry"].map((t) => h("th", { scope: "col" }, t)))),
        ...GROUPS.map(([name, keys]) => h("tbody", {},
          h("tr", { class: "group" }, h("th", { colspan: "5", scope: "colgroup" }, name)),
          ...keys.map(fieldRow))))));
}

function download() {
  const payload = {
    assessmentDecision: { status: state.final.status, decidedAt: state.final.at, note: state.note || null },
    reviewerDecisions: state.decisions,
    ...state.current,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  const a = h("a", { href: url, download: `assessment_${state.final.status}_${state.current.asOfDate}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function finalise(status) {
  state.final = { status, at: new Date().toISOString() };
  render();
}

/** The rules behind the result, with the settings a reviewer may change. */
function rulesBlock() {
  const draft = state.draft;
  const sync = () => {
    const changed = draftChanged();
    $("#reanalyze").disabled = !changed || busy();
    $("#pending").hidden = !changed;
    const approve = $("#decision .btn.approve");
    approve.disabled = changed || Boolean(approve.dataset.blocked);
  };
  const set = (key, number) => (e) => {
    const v = number ? Math.floor(Number(e.target.value)) : e.target.value;
    draft[key] = number ? (v > 0 ? v : state.rules[key]) : v || state.rules[key];
    sync();
  };
  const input = (label, key, attrs, number) => h("label", {}, label,
    h("input", { ...attrs, value: String(draft[key]), "data-key": `rule:${key}`, oninput: set(key, number) }));
  const r = state.rules;
  return h("div", { class: "rules" },
    h("h3", {}, "Rules and settings"),
    h("ul", {},
      h("li", {}, `Bank, brokerage and mortgage statements and pay stubs: up to ${r.maxStatementAgeDays} days old.`),
      h("li", {}, "Benefit award letters: this year's. Tax documents: last year or newer."),
      h("li", {}, "Medicaid notice and care assessment: up to 6 months. Most other documents: up to 1 year."),
      h("li", {}, `Money transfers are checked for the last ${r.lookbackMonths} months.`),
      h("li", {}, `Income counted: ${r.incomeBasis}. Only passed or approved documents are counted.`)),
    h("div", { class: "settings" },
      input("As of date", "asOfDate", { type: "date" }),
      h("label", {}, "Income basis", h("select", { "data-key": "rule:incomeBasis", onchange: set("incomeBasis") },
        ...[["gross", "Gross"], ["net", "Net"]].map(([v, t]) => h("option", { value: v, selected: draft.incomeBasis === v }, t)))),
      input("Statement max age (days)", "maxStatementAgeDays", { type: "number", min: "1" }, true),
      input("Look-back (months)", "lookbackMonths", { type: "number", min: "1", max: "120" }, true),
      h("button", { class: "btn primary", type: "button", id: "reanalyze", disabled: !draftChanged() || busy(), onclick: () => {
        state.rules = { ...state.draft };
        caseChanged();
        evaluate();
      } }, "Re-analyze")),
    h("p", { class: "muted small", id: "pending", hidden: !draftChanged() }, "Press Re-analyze to apply your changes before approving."));
}

function renderDecision() {
  const root = $("#decision");
  if (!state.current?.documents.length) return root.replaceChildren();
  const left = waiting().length;
  const blank = state.current.qualification.unresolved;
  const errors = state.current.overview.errors;
  const blocked = busy() ? "Wait until every file has been processed." :
    left ? "Approve or reject the passed documents first." :
    !anyApproved() ? "Approve at least one document." : null;

  if (state.final) {
    const ok = state.final.status === "approved";
    return root.replaceChildren(h("div", { class: `card final ${ok ? "good" : "bad"}` },
      h("div", {},
        h("h2", {}, ok ? "Assessment approved" : "Assessment rejected"),
        h("p", {}, ok ? "Download the approved figures to use them in the financial assessment." : "These figures will not be used for the financial assessment.")),
      h("span", { class: "grow" }),
      h("button", { class: "btn primary", type: "button", onclick: download }, "Download result"),
      h("button", { class: "btn", type: "button", onclick: () => { state.final = null; render(); } }, "Undo")));
  }

  root.replaceChildren(h("div", { class: "card decision" },
    h("h2", {}, "Final decision"),
    rulesBlock(),
    h("p", { class: "statement" }, "By approving, you confirm these figures can be used for the financial assessment."),
    errors ? h("p", { class: "callout warn" }, `${errors} file${errors === 1 ? "" : "s"} could not be processed. Remove and upload again if needed.`) : null,
    blank.length ? h("p", { class: "callout warn" }, `${blank.length} unconfirmed field${blank.length === 1 ? "" : "s"} will be left blank.`) : null,
    h("textarea", { rows: "2", placeholder: "Reviewer note (optional)", "aria-label": "Reviewer note", "data-key": "note", oninput: (e) => (state.note = e.target.value) }, state.note),
    h("div", { class: "actions" },
      h("span", { class: "muted" }, blocked || "Ready to decide."),
      h("span", { class: "grow" }),
      h("button", { class: "btn reject big", type: "button", disabled: busy(), onclick: () => finalise("rejected") }, "Reject"),
      h("button", { class: "btn approve on big", type: "button", disabled: Boolean(blocked) || draftChanged(), "data-blocked": blocked ? "1" : null, onclick: () => finalise("approved") }, "Approve for assessment"))));
}

function renderSteps() {
  const docs = state.current?.documents.length;
  const at = state.final ? 4 : !state.files.length || busy() || !docs ? 0 : waiting().length || !anyApproved() ? 1 : 3;
  [...$("#steps").children].forEach((li, i) => {
    li.className = i < at ? "done" : i === at ? "now" : "";
    if (i === at) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}

function render() {
  const key = document.activeElement?.getAttribute?.("data-key");
  const y = window.scrollY;
  renderQueue();
  renderSteps();
  renderReview();
  renderQualification();
  renderDecision();
  if (state.error) problem(state.error);
  window.scrollTo(0, y);
  if (key) document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

/* ───────────────────────── boot ───────────────────────── */

async function boot() {
  state.rules = defaultRules();
  state.draft = { ...state.rules };
  const drop = $("#drop");
  const input = $("#file");
  const take = (list) => { problem(null); [...(list || [])].forEach(accept); };
  drop.addEventListener("click", () => input.click());
  drop.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), input.click()));
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("hot"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("hot"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("hot"); take(e.dataTransfer.files); });
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("change", () => { take(input.files); input.value = ""; });
  // A file dropped beside the box must not navigate away and lose the case.
  for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());

  $("#sample").addEventListener("change", (e) => { addSample(e.target.value); e.target.value = ""; });
  $("#viewerClose").addEventListener("click", () => $("#viewer").close());
  $("#viewer").addEventListener("close", () => $("#viewerBody").replaceChildren());
  window.addEventListener("beforeunload", (e) => state.files.length && e.preventDefault());
  render();

  const service = $("#service");
  try {
    state.status = await (await fetch("/api/status")).json();
    const ready = state.status.ready.azure && state.status.ready.openai;
    service.className = `pill ${ready ? "good" : "bad"}`;
    service.textContent = ready ? "Services connected" : "Keys missing in .env";
    $("#limits").textContent = `PDF, Word, Excel, PowerPoint, HTML or images · up to ${state.status.limits.maxMbPerFile} MB and ${state.status.limits.maxPagesPerFile} pages each`;
    // A deployed copy has no sample files: hide the empty list.
    $("#sample").closest(".upload-foot").hidden = !state.status.samples.length;
    $("#sample").append(...state.status.samples.map((s, i) => h("option", { value: String(i) }, s.name)));
  } catch {
    service.className = "pill bad";
    service.textContent = "Server unreachable";
  }
}

boot();

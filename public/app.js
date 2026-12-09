"use strict";

/* No framework. All document text goes through textContent (see h()), so
   nothing in a document can inject markup. */

const $ = (s) => document.querySelector(s);

// Age rule and rules/settings panels are hidden for now. Set to true to show them again.
const SHOW_RULES = false;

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
  decisions: {}, // documentId -> "approve" (shown as Verified) | "reject"
  notes: {}, // documentId -> reviewer's note
  figDraft: {}, // documentId -> { ref: value | null } typed but not verified yet
  used: new Set(), // field keys the reviewer brought into the financials
  page: 1, // 1 upload, 2 review documents, 3 qualification and decision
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
  if (res.status === 401) { showLogin(); throw new Error("Please sign in again."); }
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
      delete state.figDraft[d.id];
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
  for (const bag of [state.decisions, state.notes, state.figDraft]) for (const key of Object.keys(bag)) if (key.startsWith(`${id}#`)) delete bag[key];
  caseChanged();
  render();
  evaluate();
}

/* ───────────────────────── evaluation ───────────────────────── */

/** Anything that can change a figure withdraws an earlier final decision. */
function caseChanged() {
  state.final = null;
  state.used = new Set(); // figures are chosen again after a change
}

function today() {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const defaultRules = () => ({ asOfDate: today(), incomeBasis: "gross", maxStatementAgeDays: 90, lookbackMonths: 60 });

async function post(body) {
  const res = await fetch("/api/evaluate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (res.status === 401) { showLogin(); throw new Error("Please sign in again."); }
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
    const current = await post({ ...common, reviews });
    if (mine !== state.evalSeq) return; // a newer request is on its way
    Object.assign(state, { base, current, error: null });
  } catch (e) {
    if (mine !== state.evalSeq) return;
    state.error = e.message;
  }
  render();
}

/** Figures typed in the review panel only count once the document is verified. */
function commitDraft(id) {
  const [fileId, index] = id.split("#");
  const doc = state.files.find((f) => f.id === fileId)?.result.documents.find((x) => x.index === Number(index));
  const edits = { ...doc?.figureEdits };
  for (const [ref, value] of Object.entries(state.figDraft[id] || {})) {
    if (value === null) delete edits[ref];
    else edits[ref] = value;
  }
  if (doc) doc.figureEdits = Object.keys(edits).length ? edits : undefined;
  delete state.figDraft[id];
}

function decide(id, value) {
  if (value === "approve") commitDraft(id);
  else delete state.figDraft[id]; // a rejected document keeps its earlier figures
  state.decisions[id] = value;
  // move on to the next document still waiting for a decision
  const docs = state.base.documents;
  const at = docs.findIndex((d) => d.id === id);
  const next = [...docs.slice(at + 1), ...docs.slice(0, at)].find((d) => d.extractedFields && !state.decisions[d.id]);
  if (next) state.tab = next.id;
  caseChanged();
  evaluate();
}

/** Edit: take the decision back so the reviewer can change things and decide again. */
function reopen(id) {
  delete state.decisions[id];
  state.tab = id;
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

/** Every page can be opened, even with nothing uploaded (it shows an empty page). The financials wait while files are still being processed. */
const ready = (page = 2) => page < 3 || !busy();

/** What a page shows before there is anything to show on it. */
function emptyPage(title, heading, body, back, next) {
  return [
    h("div", { class: "section-head" }, h("h2", {}, title)),
    h("div", { class: "empty-state" },
      h("p", { class: "empty-title" }, heading),
      h("p", { class: "empty-body" }, body)),
    pageNav(back, next),
  ];
}

function goTo(page) {
  if (page > 1 && !ready(page)) return;
  state.page = page;
  render();
  window.scrollTo(0, 0);
}

/** Back and next buttons for a page. */
function pageNav(back, next) {
  return h("div", { class: "page-nav" },
    back ? h("button", { class: "btn", type: "button", "data-key": `back:${back.to}`, onclick: () => goTo(back.to) }, back.text) : null,
    h("span", { class: "grow" }),
    next ? h("button", { class: "btn primary", type: "button", "data-key": `next:${next.to}`, disabled: !ready(next.to), onclick: () => goTo(next.to) }, next.text) : null);
}

/** Arrows to move between the documents on page 2. */
function pager(docs) {
  const at = docs.findIndex((d) => d.id === state.tab);
  const go = (to) => () => { state.tab = docs[to].id; render(); };
  return h("div", { class: "pager" },
    h("button", { class: "btn arrow", type: "button", "aria-label": "Previous document", title: "Previous document", disabled: at <= 0, onclick: go(at - 1) }, "←"),
    h("span", { class: "muted" }, `Document ${at + 1} of ${docs.length}`),
    h("button", { class: "btn arrow", type: "button", "aria-label": "Next document", title: "Next document", disabled: at >= docs.length - 1, onclick: go(at + 1) }, "→"));
}

const isSupporting = (result) => result?.status === "not_relevant" && result.documents?.every((d) => d.document_type === "power_of_attorney");

/** Status of an uploaded file: Needs review, Verified or Rejected. */
function fileTag(f) {
  if (isSupporting(f.result)) return ["Supporting document", ""];
  const invalid = ["error", "rejected", "unreadable", "not_relevant", "not_financial"].includes(f.result.status);
  if (invalid) return ["Rejected", "failed"];
  const docs = (state.base?.documents || []).filter((d) => d.extractedFields && d.id.startsWith(`${f.id}#`));
  if (!docs.length || docs.some((d) => !state.decisions[d.id])) return ["Needs review", "review"];
  return docs.some((d) => state.decisions[d.id] === "approve") ? ["Verified", "done"] : ["Rejected", "failed"];
}

/** OCR accuracy of a whole file: the documents' scores, weighted by words read. */
function fileOcr(f) {
  const scored = (f.result?.documents || []).map((d) => d.ocr).filter(Boolean);
  const words = scored.reduce((a, o) => a + o.words, 0);
  return words ? scored.reduce((a, o) => a + o.average * o.words, 0) / words : null;
}

const ocrTone = (v) => (v >= 0.9 ? "good" : v >= 0.8 ? "warn" : "bad");

/** Open the review page at this file's first document. */
function openFile(fileId) {
  const doc = state.base?.documents.find((d) => d.id.startsWith(`${fileId}#`));
  if (!doc || !ready(2)) return;
  state.tab = doc.id;
  goTo(2);
}

function renderQueue() {
  $("#queue").replaceChildren(...state.files.map((f) => {
    const done = Boolean(f.result);
    const [tag, tone] = done ? fileTag(f) : [STAGE_TEXT[f.stage] || "Working", ""];
    return h("li", { class: tone },
      h("div", { class: "queue-row" },
        done && state.base?.documents.some((d) => d.id.startsWith(`${f.id}#`))
          ? h("button", { class: "queue-name link-name", type: "button", title: "Open this document in the review", "data-key": `open:${f.id}`, onclick: () => openFile(f.id) }, f.name)
          : h("span", { class: "queue-name", title: f.name }, f.name),
        done && fileOcr(f) !== null ? h("span", { class: `pill ${ocrTone(fileOcr(f))}`, title: "OCR accuracy: how confidently the text was read" }, `OCR ${percent(fileOcr(f))}`) : null,
        h("span", { class: "queue-stage" }, tag),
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

const absolute = (v) => (typeof v === "number" ? Math.abs(v) : v);

/** Hold a typed value (null = go back to what was read). Nothing is recalculated until the document is verified. */
function setFigure(d, f, value) {
  const mine = { ...state.figDraft[d.id] };
  const same = value === null ? !f.edited : value === absolute(f.amount);
  if (same) delete mine[f.ref];
  else mine[f.ref] = value;
  if (Object.keys(mine).length) state.figDraft[d.id] = mine;
  else delete state.figDraft[d.id];
  render();
}

function undoDraft(d, f) {
  const mine = { ...state.figDraft[d.id] };
  delete mine[f.ref];
  if (Object.keys(mine).length) state.figDraft[d.id] = mine;
  else delete state.figDraft[d.id];
  render();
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
  const counted = absolute(f.amount); // what the totals use now
  const was = absolute(f.originalAmount);
  const draft = state.figDraft[d.id]?.[f.ref]; // undefined: nothing typed
  const pending = draft !== undefined;
  const now = !pending ? counted : draft === null ? (f.edited ? was : counted) : draft;
  attrs.disabled = Boolean(state.decisions[d.id]); // verified or rejected: press Edit first
  let input;
  if (kind === "medicaid") {
    input = h("select", { ...attrs, onchange: (e) => setFigure(d, f, e.target.value) },
      ...STATUS_OPTIONS.map(([v, t]) => h("option", { value: v, selected: now === v }, t)));
  } else {
    const text = typeof now !== "number" ? "" : kind === "stay" ? String(now) : now.toFixed(2);
    input = h("input", { ...attrs, inputmode: "decimal", value: text, placeholder: "Not read", onchange: (e) => {
      const raw = e.target.value.replace(/[$,\s]/g, "");
      if (raw === "") return setFigure(d, f, null); // empty goes back to what was read
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || (kind === "stay" && (!Number.isInteger(n) || n === 0))) {
        e.target.value = text;
        return problem("Enter a number that is zero or more.");
      }
      problem(null);
      setFigure(d, f, n);
    } });
  }
  const working = workingFor(d, f);
  return h("tr", { class: working.counted ? "" : "off" },
    h("td", {}, f.label),
    h("td", { class: "num" }, kind === "stay" || kind === "medicaid" ? null : "$ ", input),
    h("td", { class: "why" },
      h("p", { class: working.counted ? "line counted" : "line" }, working.line),
      ...working.notes.map((n) => h("p", { class: "note" }, n)),
      pending ? h("div", { class: "edited" },
        `Changed · was ${counted === null ? "blank" : shown(f.key, counted)} · counts after you verify `,
        h("button", { class: "link", type: "button", onclick: () => undoDraft(d, f) }, "Undo")) :
      f.edited ? h("div", { class: "edited" },
        `Edited · was ${was === null ? "blank" : shown(f.key, was)} `,
        state.decisions[d.id] ? null : h("button", { class: "link", type: "button", onclick: () => setFigure(d, f, null) }, "Undo")) : null));
}

const percent = (v) => `${Math.round(v * 1000) / 10}%`;

/** How well OCR read this document, and how sure the AI is about its type. */
function confidenceRow(d) {
  const o = d.ocr;
  const tone = !o ? "mute" : o.average >= 0.9 ? "good" : o.average >= 0.8 ? "warn" : "bad";
  return row("OCR accuracy",
    o ? pill([tone, percent(o.average)]) : pill(["mute", "OCR score not available"]),
    d.confidence != null ? pill(["info", `Document type ${percent(d.confidence)}`]) : null,
    o ? h("p", { class: "muted small" },
      `${o.words.toLocaleString("en-US")} words read · ${o.lowWordPercent}% scored below 80%`,
      o.pages.length > 1 ? ` · by page: ${o.pages.map((p) => `${p.page}: ${percent(p.confidence)}`).join(", ")}` : "") : null);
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
    h("select", { class: "category", "aria-label": "Document category", "data-key": `category:${d.id}`, disabled: Boolean(entry.rereading) || Boolean(state.decisions[d.id]), onchange: (e) => readAgain(d, { category: e.target.value }) },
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
    h("dl", {}, categoryRow(d), d.ocr ? confidenceRow(d) : null));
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
      confidenceRow(d),
      row("Used for", categories.length ? h("span", { class: "checks" }, ...categories.map((c) => h("span", { class: "tag" }, c))) : "None"),
      row("Summary", h("p", {}, d.summary)),
      row("Figures", figures.length
        ? h("table", { class: "figures" }, h("tbody", {}, ...figures.map((f) => figureRow(d, f))))
        : h("span", { class: "muted" }, "No qualification figures.")),
      row("Review note", h("textarea", { class: "doc-note", rows: "2", placeholder: "Note for this document (optional)", "aria-label": "Review note for this document", "data-key": `note:${d.id}`, oninput: (e) => (state.notes[d.id] = e.target.value) }, state.notes[d.id] || "")),
      SHOW_RULES ? ageRow(d) : null),
    d.reasons.length && d.decision !== "accepted" ? h("ul", { class: "reasons" }, ...d.reasons.map((r) => h("li", {}, r))) : null,
    d.warnings.map((w) => h("p", { class: "callout warn" }, w)),
    h("div", { class: "actions" },
      mine ? pill(mine === "approve" ? ["good", "Verified"] : ["bad", "Rejected"]) : null,
      h("span", { class: "muted" },
        mine ? "Press Edit to change it." :
        state.figDraft[d.id] ? "Your changes count after you verify." :
        d.decision === "accepted" ? "Waiting for your decision" : "Not counted unless verified"),
      h("span", { class: "grow" }),
      mine
        ? h("button", { class: "btn", type: "button", "data-key": `edit:${d.id}`, onclick: () => reopen(d.id) }, "Edit")
        : [
          h("button", { class: "btn approve", type: "button", "data-key": `verify:${d.id}`, onclick: () => decide(d.id, "approve") },
            d.decision === "accepted" ? "Verify" : "Verify anyway"),
          h("button", { class: "btn reject", type: "button", "data-key": `reject:${d.id}`, onclick: () => decide(d.id, "reject") }, "Reject")]));
}

function renderReview() {
  const root = $("#review");
  const docs = state.base?.documents || [];
  if (!docs.length) {
    const waiting = state.files.some((f) => !f.result);
    return root.replaceChildren(...emptyPage("Review documents",
      waiting ? "Documents are still being processed" : "No documents to review yet",
      waiting ? "Each document appears here as soon as it has been read." : "Upload documents first. Each one will appear here to check and verify.",
      { to: 1, text: "← Upload" }, { to: 3, text: "Financials →" }));
  }
  if (!docs.some((d) => d.id === state.tab)) state.tab = (waiting()[0] || docs[0]).id;
  const left = waiting().length;
  const more = state.files.filter((f) => !f.result).length;
  root.replaceChildren(
    h("div", { class: "section-head" },
      h("h2", {}, "Review documents"),
      h("span", { class: "muted" }, [left ? `${left} waiting for your decision` : "All passed documents decided", more && ` · ${more} more file${more === 1 ? "" : "s"} still processing`].filter(Boolean).join("")),
      h("span", { class: "grow" }),
      pager(docs),
      left > 0 &&
        h("button", { class: "btn", type: "button", onclick: () => {
          for (const d of waiting()) { commitDraft(d.id); state.decisions[d.id] = "approve"; }
          caseChanged();
          evaluate();
        } }, "Verify all that passed")),
    h("div", { class: "card" },
      h("div", { class: "tabs", role: "tablist" }, ...docs.map((d) => {
        const [tone, mark] = tabState(d);
        return h("button", { class: `tab${d.id === state.tab ? " on" : ""}`, type: "button", role: "tab", "aria-selected": String(d.id === state.tab), "data-key": `tab:${d.id}`, onclick: () => { state.tab = d.id; render(); } },
          h("span", { class: `mark ${tone}` }, mark), h("span", { class: "tab-name" }, d.filename), h("small", {}, d.category === "other" ? d.documentLabel || "Other document" : d.categoryLabel));
      })),
      documentPanel(docs.find((d) => d.id === state.tab)),
      pager(docs)),
    pageNav({ to: 1, text: "← Upload" }, { to: 3, text: "Financials →" }));
}

/** A figure is only part of the financials once the reviewer presses Use. */
const used = (key) => state.used.has(key);

/** Fields that have a value taken from documents the reviewer verified. */
function verifiedSuggestions() {
  const out = [];
  for (const [, keys] of GROUPS) {
    for (const key of keys) {
      const f = state.current.qualification.fields[key];
      if (f.value === null || f.value === undefined) continue;
      const files = [...new Set(f.sources.filter((s) => s.counted && state.decisions[s.documentId] === "approve").map((s) => s.filename))];
      if (files.length) out.push({ key, label: f.label, value: f.value, files });
    }
  }
  return out;
}

function setUsed(keys, on) {
  for (const k of keys) (on ? state.used.add(k) : state.used.delete(k));
  render();
}

/** "From verified documents": the values to bring into the financials. */
function verifiedBox() {
  const items = verifiedSuggestions();
  if (!items.length) return null;
  const open = items.filter((i) => !used(i.key));
  return h("div", { class: "verified-box" },
    h("p", { class: "verified-head" }, h("b", {}, "✓ From verified documents"), " these figures come from documents you verified"),
    ...items.map((i) => h("div", { class: "verified-row" },
      h("span", { class: "verified-label" }, i.label),
      h("b", { class: "verified-value" }, shown(i.key, i.value)),
      h("span", { class: "verified-file", title: i.files.join(", ") }, i.files.join(", ")),
      used(i.key)
        ? h("button", { class: "btn done", type: "button", "data-key": `use:${i.key}`, title: "Press to take it out again", onclick: () => setUsed([i.key], false) }, "✓ Used")
        : h("button", { class: "btn", type: "button", "data-key": `use:${i.key}`, onclick: () => setUsed([i.key], true) }, "Use this"))),
    open.length ? h("button", { class: "btn", type: "button", "data-key": "use:all", onclick: () => setUsed(open.map((i) => i.key), true) }, `Use all ${open.length}`) : null);
}

function fieldRow(key) {
  const f = state.current.qualification.fields[key];
  const on = used(key) && f.value !== null;
  const hasValue = f.value !== null && f.value !== undefined;
  return h("tr", { class: on ? FIELD[f.status][0] : "" },
    h("th", { scope: "row" }, f.label),
    h("td", { class: `value${on ? "" : " none"}` }, on ? shown(key, f.value) : "—"),
    h("td", {}, pill(on ? FIELD[f.status] : hasValue ? ["mute", "Not used yet"] : FIELD[f.status])));
}

const settledCount = () => Object.entries(state.current?.qualification.fields || {}).filter(([key, f]) => used(key) && f.value !== null).length;

function renderQualification() {
  const root = $("#qualification");
  if (!state.current?.documents.length) {
    return root.replaceChildren(...emptyPage("Financials",
      "No financials yet",
      "Upload and verify documents first. Their figures can then be brought in here.",
      { to: 2, text: "← Review documents" }));
  }
  const done = settledCount();
  root.replaceChildren(
    h("div", { class: "section-head" },
      h("h2", {}, "Financials"),
      h("span", { class: "muted" }, "Use the figures from verified documents"),
      h("span", { class: "grow" }),
      h("div", { class: "meter", role: "img", "aria-label": `${done} of 10 fields filled` },
        h("div", { class: "bar" }, h("i", { style: `width:${done * 10}%` })), h("b", {}, `${done}/10`)),
      h("button", { class: "btn", type: "button", "data-key": "back:2", onclick: () => goTo(2) }, "← Review documents")),
    verifiedBox(),
    h("div", { class: "card table-wrap" },
      h("table", { class: "fields" },
        h("thead", {}, h("tr", {}, ...["Field", "Value", "Status"].map((t) => h("th", { scope: "col" }, t)))),
        ...GROUPS.map(([name, keys]) => h("tbody", {},
          h("tr", { class: "group" }, h("th", { colspan: "3", scope: "colgroup" }, name)),
          ...keys.map(fieldRow))))));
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
  const blank = Object.keys(state.current.qualification.fields).filter((k) => !used(k) || state.current.qualification.fields[k].value === null);
  const errors = state.current.overview.errors;
  const blocked = busy() ? "Wait until every file has been processed." :
    left ? "Verify or reject the passed documents first." :
    !anyApproved() ? "Verify at least one document." : null;

  if (state.final) {
    const ok = state.final.status === "approved";
    return root.replaceChildren(h("div", { class: `card final ${ok ? "good" : "bad"}` },
      h("div", {},
        h("h2", {}, ok ? "Assessment approved" : "Assessment rejected"),
        h("p", {}, ok ? "These figures can be used for the financial assessment." : "These figures will not be used for the financial assessment.")),
      h("span", { class: "grow" }),
      h("button", { class: "btn", type: "button", onclick: () => { state.final = null; render(); } }, "Undo")));
  }

  root.replaceChildren(h("div", { class: "card decision" },
    h("h2", {}, "Final decision"),
    SHOW_RULES ? rulesBlock() : null,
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
  const at = state.page - 1;
  [...$("#steps").children].forEach((li, i) => {
    const has = [state.files.length > 0, Boolean(state.base?.documents.length), true][i]; // a step with nothing in it is not ticked
    li.className = (i < at && has) || (state.final && i === 2) ? "done" : i === at ? "now" : "";
    li.classList.toggle("link", i !== at && (i === 0 || ready(i + 1)));
    li.tabIndex = i !== at && (i === 0 || ready(i + 1)) ? 0 : -1;
    if (i === at) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}

function render() {
  const key = document.activeElement?.getAttribute?.("data-key");
  const y = window.scrollY;
  $("#page1").hidden = state.page !== 1;
  $("#review").hidden = state.page !== 2;
  $("#qualification").hidden = $("#decision").hidden = state.page !== 3;
  renderQueue();
  renderSteps();
  $("#nav1").replaceChildren(...(state.page === 1 && state.files.length ? [pageNav(null, { to: 2, text: "Review documents →" }).lastChild] : []));
  renderReview();
  renderQualification();
  renderDecision();
  if (state.error) problem(state.error);
  window.scrollTo(0, y);
  if (key) document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

/* ───────────────────────── boot ───────────────────────── */

const warnLeaving = (e) => state.files.length && e.preventDefault();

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

  [...$("#steps").children].forEach((li, i) => {
    const open = () => li.classList.contains("link") && goTo(i + 1);
    li.addEventListener("click", open);
    li.addEventListener("keydown", (e) => e.key === "Enter" && open());
  });
  $("#sample").addEventListener("change", (e) => { addSample(e.target.value); e.target.value = ""; });
  $("#viewerClose").addEventListener("click", () => $("#viewer").close());
  $("#viewer").addEventListener("close", () => $("#viewerBody").replaceChildren());
  window.addEventListener("beforeunload", warnLeaving);
  render();

  $("#loginForm").addEventListener("submit", signIn);
  $("#logout").addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST" }).catch(() => {});
    window.onbeforeunload = null;
    window.removeEventListener("beforeunload", warnLeaving);
    location.reload();
  });
  const session = await fetch("/api/session").then((r) => r.json()).catch(() => ({ loginRequired: false, signedIn: true }));
  state.login = session;
  if (session.loginRequired && !session.signedIn) return showLogin(session.configured ? "" : "Login is not set up yet. Ask the administrator to set the username and password.");
  loadStatus();
}

function showLogin(message) {
  document.body.classList.add("locked");
  $("#login").hidden = false;
  $("#logout").hidden = true;
  const p = $("#loginProblem");
  p.hidden = !message;
  p.textContent = message || "";
  $("#loginUser").focus();
}

async function signIn(e) {
  e.preventDefault();
  const p = $("#loginProblem");
  p.hidden = true;
  $("#loginGo").disabled = true;
  try {
    const res = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: $("#loginUser").value, password: $("#loginPass").value }) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || "Could not sign in.");
    $("#loginPass").value = "";
    document.body.classList.remove("locked");
    $("#login").hidden = true;
    state.login = { loginRequired: true, signedIn: true };
    if (!state.status) await loadStatus();
    else $("#logout").hidden = false;
  } catch (err) {
    p.textContent = err.message;
    p.hidden = false;
  }
  $("#loginGo").disabled = false;
}

async function loadStatus() {
  const service = $("#service");
  $("#logout").hidden = !state.login?.loginRequired;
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

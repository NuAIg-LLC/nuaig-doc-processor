"use strict";

/* No framework, no build step. Every piece of document text goes through
   textContent (see h()), so nothing in a document can inject markup. */

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function icon(name, cls = "") {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", `i ${cls}`.trim());
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/* ───────────────────────────── state ───────────────────────────── */

const state = {
  status: null,
  busy: false,
  stage: null,
  result: null,
  error: null,
  doc: 0,
  tab: "structured",
  showEmpty: false,
  split: false,
  activeFixture: null,
  source: null, // { url, name, local } the raw file being viewed
};

/** Point the viewer at a file. Local uploads use a blob URL; nothing is sent back to the server. */
function setSource(url, name, local) {
  if (state.source?.local) URL.revokeObjectURL(state.source.url);
  state.source = { url, name, local };
}

const STEPS = [
  { key: "check", label: "File checks", note: "Type, size, encryption", icon: "search" },
  { key: "ocr", label: "Azure OCR", note: "Text, tables, reading order", icon: "scan" },
  { key: "classify", label: "Gate", note: "Financial? Which type?", icon: "gate" },
  { key: "extract", label: "Extraction", note: "Fill the template", icon: "brain" },
  { key: "validate", label: "Validation", note: "Evidence and totals", icon: "shield" },
];

const STATUS_PILL = {
  ok: ["asset", "Extracted"],
  not_financial: ["warn", "Not financial"],
  needs_review: ["warn", "Needs review"],
  unreadable: ["debt", "Unreadable"],
  rejected: ["debt", "Rejected"],
  error: ["debt", "Error"],
};

/* ───────────────────────────── top bar & footer ───────────────────────────── */

function renderTop() {
  const box = $("#statusPills");
  box.replaceChildren();
  const s = state.status;
  if (!s) return box.append(h("span", { class: "pill" }, "Connecting"));
  box.append(
    h("span", { class: `pill dot ${s.azure.ready ? "asset" : "debt"}` }, s.azure.ready ? "Azure OCR" : "Azure not configured"),
    h("span", { class: `pill dot ${s.llm.ready ? "brand" : "debt"}` }, s.llm.ready ? `OpenAI · ${s.llm.model}` : "OpenAI not configured"),
  );
}

function renderFoot() {
  const f = $("#foot");
  f.replaceChildren();
  const s = state.status;
  f.append(h("span", {}, icon("scan"), "Azure Document Intelligence · prebuilt-layout"));
  if (s) {
    f.append(h("span", {}, `${s.templates.length} templates loaded`));
    f.append(h("span", {}, `Gate threshold ${Math.round(s.gate.minConfidence * 100)}%`));
    if (s.azure.host) f.append(h("span", { class: "mono", style: "font-family:var(--mono)" }, s.azure.host));
  }
  f.append(h("span", { class: "grow" }), h("span", {}, "Documents are processed in memory and never stored."));
}

/* ───────────────────────────── fixtures ───────────────────────────── */

function renderFixtures() {
  const box = $("#fixtures");
  box.replaceChildren();
  const sets = state.status?.fixtures || [];
  $("#fixCount").textContent = sets.reduce((n, s) => n + s.files.length, 0);
  if (!sets.length) return box.append(h("p", { class: "rail-note", style: "border:0;margin:0;padding:0" }, "No fixture folders were found on this machine."));

  for (const set of sets) {
    box.append(h("div", { class: "fix-set" }, set.label));
    for (const file of set.files) {
      const key = `${set.id}/${file}`;
      const m = /^([A-Za-z]?\d+)[_-]?(.*)\.[^.]+$/.exec(file);
      const tag = m ? m[1] : "·";
      const name = (m ? m[2] : file).replace(/_/g, " ").trim() || file;
      box.append(
        h(
          "button",
          { class: `fix${state.activeFixture === key ? " active" : ""}${/NEG/i.test(file) ? " neg" : ""}`, disabled: state.busy, title: file, onclick: () => runFixture(set.id, file) },
          h("span", { class: "tag" }, tag),
          h("span", { class: "nm" }, name),
        ),
      );
    }
  }
}

/* ───────────────────────────── drop zone ───────────────────────────── */

function setupDrop() {
  const drop = $("#drop");
  const input = $("#file");
  const open = () => !state.busy && input.click();
  drop.addEventListener("click", open);
  drop.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open()));
  drop.addEventListener("dragenter", (e) => { e.preventDefault(); if (!state.busy) { drop.classList.add("hot"); $("#dropTitle").textContent = "Release to analyse"; } });
  drop.addEventListener("dragover", (e) => e.preventDefault());
  drop.addEventListener("dragleave", (e) => { e.preventDefault(); drop.classList.remove("hot"); $("#dropTitle").textContent = "Drop a document"; });
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("hot");
    $("#dropTitle").textContent = "Drop a document";
    if (!state.busy) accept(e.dataTransfer.files?.[0]);
  });
  input.addEventListener("change", () => { accept(input.files?.[0]); input.value = ""; });
}

function problem(msg) {
  const p = $("#problem");
  p.hidden = !msg;
  p.textContent = msg || "";
}

function accept(file) {
  if (!file) return;
  const max = (state.status?.maxMb ?? 4.5) * 1048576;
  if (file.size > max) {
    problem(`That file is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${state.status?.maxMb ?? 4.5} MB.`);
    state.result = null; state.error = null; state.activeFixture = null;
    render();
    return;
  }
  problem(null);
  const fd = new FormData();
  fd.append("file", file);
  state.activeFixture = null;
  setSource(URL.createObjectURL(file), file.name, true);
  run("/api/analyze", fd);
}

function runFixture(set, name) {
  problem(null);
  state.activeFixture = `${set}/${name}`;
  setSource(`/api/fixture/${encodeURIComponent(set)}/${encodeURIComponent(name)}`, name, false);
  run(`/api/analyze-fixture/${encodeURIComponent(set)}/${encodeURIComponent(name)}`, null);
}

/* ───────────────────────────── run ───────────────────────────── */

async function run(url, body) {
  state.busy = true;
  state.stage = "check";
  state.result = null;
  state.error = null;
  state.doc = 0;
  state.tab = "structured";
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });

  try {
    const res = await fetch(url, { method: "POST", body });
    const ctype = res.headers.get("content-type") || "";
    if (!ctype.includes("ndjson")) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `Request failed (${res.status}).`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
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
        if (msg.stage) { state.stage = msg.stage; renderStage(); }
        if (msg.result) state.result = msg.result;
      }
    }
    if (!state.result) throw new Error("The server closed the connection before finishing.");
  } catch (e) {
    state.error = e.message || "The request failed.";
  } finally {
    state.busy = false;
    state.stage = null;
    render();
  }
}

/* ───────────────────────────── stage panel ───────────────────────────── */

function renderStage() {
  const root = $("#stage");
  root.replaceChildren();
  if (state.busy) return root.append(pipelineView());
  if (state.error) return root.append(notice("debt", "Request failed", state.error));
  if (state.result) return resultView(root, state.result);
  heroView(root);
}

function render() {
  renderTop();
  renderFixtures();
  $("#drop").classList.toggle("disabled", state.busy);
  renderStage();
}

function notice(tone, title, text, ico = "alert") {
  return h("div", { class: `card notice tone-${tone}` }, h("span", { class: "ico" }, icon(ico)), h("div", {}, h("h3", {}, title), h("p", {}, text)));
}

/* ───────────────────────────── hero ───────────────────────────── */

function heroView(root) {
  const ready = state.status?.azure.ready && state.status?.llm.ready;
  root.append(
    h(
      "div",
      { class: "card pad-lg hero" },
      h("span", { class: "badge" }, icon("sparkles", "sm"), "Gated extraction"),
      h("h2", {}, h("span", { class: "grad" }, "Any document in."), h("br"), "The right JSON out, or nothing at all."),
      h("p", { class: "lead" }, "Azure OCR reads the file. A gate decides whether it is a financial document and what type it is. Only then is it extracted into the matching template, and every figure is checked against the text it came from."),
      h("div", { class: "cue" }, icon("arrow"), ready ? "Pick a fixture on the left, or drop your own file." : "Add your keys to .env (see .env.example), then restart the server."),
    ),
    h(
      "div",
      { class: "cap-grid" },
      ...[
        ["Gate before extraction", "Non-financial documents are refused up front. Room numbers, times and ZIP codes never become money, and no key is filled."],
        ["Dynamic templates", "The gate picks one of the template files in server/templates. Unknown financial documents fall back to a default template that can still carry extra fields."],
        ["Null, never zero", "A value that is not on the page stays null. Superseded figures, subtotals and decoys are kept out of the live fields."],
        ["Verified, not trusted", "Each amount must appear in the OCR text. Totals, line items and running balances are re-added, and anything that fails is flagged."],
      ].map(([t, b]) => h("div", { class: "card pad cap" }, h("h3", {}, t), h("p", {}, b))),
    ),
    h("p", { class: "fineprint" }, "Every extracted figure is a candidate for human verification. Identity numbers are reported as types only and are never copied into a value field."),
  );
}

/* ───────────────────────────── pipeline ───────────────────────────── */

function pipelineView() {
  const idx = Math.max(0, STEPS.findIndex((s) => s.key === state.stage));
  return h(
    "div",
    { class: "card pad-lg", id: "pipeline" },
    h("div", { class: "run-head" }, h("span", { class: "ping" }), h("span", {}, "Analysing document", h("small", {}, "usually 10 to 30 seconds"))),
    h(
      "div",
      { class: "steps" },
      h("div", { class: "track" }, h("b", { style: `width:${(idx / (STEPS.length - 1)) * 100}%` })),
      ...STEPS.map((s, i) =>
        h(
          "div",
          { class: `step${i < idx ? " done" : i === idx ? " live" : ""}` },
          h("div", { class: "ico" }, icon(i < idx ? "check" : s.icon)),
          h("div", {}, h("b", { class: "t" }, s.label), h("small", {}, s.note)),
        ),
      ),
    ),
    h("div", { class: "skel" }, [0, 1, 2].map(() => h("div", {}, h("i"), h("i")))),
  );
}

/* ───────────────────────────── results ───────────────────────────── */

function pill(status) {
  const [tone, text] = STATUS_PILL[status] || ["", status];
  return h("span", { class: `pill ${tone}` }, text);
}

function resultView(root, r) {
  const docs = r.documents || [];
  root.append(
    h(
      "div",
      { class: "card res-head" },
      h(
        "div",
        { style: "min-width:0;flex:1" },
        h("p", { class: "fname" }, r.filename || "Document"),
        h(
          "div",
          { class: "meta" },
          r.kind && h("span", {}, "Format ", h("b", {}, r.kind)),
          r.ocr && h("span", {}, h("b", {}, r.ocr.missingPages?.length ? `${r.ocr.analysedPages} of ${r.ocr.pageCount}` : r.ocr.pageCount), r.ocr.pageCount === 1 ? " page" : " pages"),
          r.ocr?.tables ? h("span", {}, h("b", {}, r.ocr.tables), " tables") : null,
          r.timings?.total != null && h("span", {}, "Done in ", h("b", {}, `${(r.timings.total / 1000).toFixed(1)}s`)),
        ),
      ),
      pill(r.status),
    ),
  );

  for (const w of r.warnings || []) root.append(notice("warn", "Not every page was analysed", w.message));
  for (const n of r.notes || []) root.append(notice("brand", "Note", n, "eye"));

  if (!docs.length) {
    const tone = r.status === "rejected" ? "debt" : "debt";
    return root.append(notice(tone, r.status === "rejected" ? "File not accepted" : "Processing failed", r.message || "Nothing could be processed.", r.status === "rejected" ? "ban" : "alert"));
  }

  if (docs.length > 1) {
    root.append(
      h(
        "div",
        { class: "doc-tabs" },
        ...docs.map((d, i) =>
          h("button", { class: `doc-tab${i === state.doc ? " on" : ""}`, onclick: () => { state.doc = i; state.tab = "structured"; renderStage(); } },
            icon("layers"), d.label, h("small", {}, `p. ${rangeText(d.pages)}`), pill(d.status)),
        ),
      ),
    );
  }

  const d = docs[Math.min(state.doc, docs.length - 1)];
  documentView(root, d, r);
}

const rangeText = (pages) => (pages.length > 1 ? `${pages[0]}–${pages[pages.length - 1]}` : String(pages[0] ?? "?"));

function gateCard(d) {
  const g = d.gate;
  if (!g) return null;
  const pct = Math.round((g.confidence ?? 0) * 100);
  const col = pct >= 70 ? "var(--asset)" : pct >= 40 ? "var(--warn)" : "var(--debt)";
  const R = 27, C = 2 * Math.PI * R;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "64"); svg.setAttribute("height", "64");
  for (const [stroke, dash] of [["color-mix(in oklab, var(--muted) 20%, transparent)", `${C} ${C}`], [col, `${(pct / 100) * C} ${C}`]]) {
    const c = document.createElementNS(ns, "circle");
    for (const [k, v] of Object.entries({ cx: 32, cy: 32, r: R, fill: "none", "stroke-width": 5, stroke, "stroke-dasharray": dash, "stroke-linecap": "round" })) c.setAttribute(k, v);
    svg.append(c);
  }
  return h(
    "div",
    { class: "card gate" },
    h("div", { class: "ring" }, svg, h("span", { class: "tnum" }, `${pct}%`)),
    h(
      "div",
      {},
      h("h3", {}, "Gate decision", h("span", { class: "pill brand" }, d.label), d.used_default_template && h("span", { class: "pill warn" }, "Default template")),
      h("p", {}, g.reason),
      g.classified_as && g.classified_as !== d.document_type && h("p", { style: "color:var(--muted);font-size:12px" }, `Classified as ${g.classified_as}`),
      g.evidence?.length ? h("div", { class: "chips" }, ...g.evidence.map((e) => h("span", { class: "chip" }, e))) : null,
    ),
  );
}

function documentView(root, d, r) {
  const gate = gateCard(d);

  /* refused: exactly the ground-truth behaviour, nothing lands in any key */
  if (d.status !== "ok") {
    const tone = d.status === "error" || d.status === "unreadable" ? "debt" : "warn";
    root.append(
      h(
        "div",
        { class: "card refused" },
        h("div", { class: `notice tone-${tone}`, style: "padding:0" },
          h("span", { class: "ico" }, icon(d.status === "not_financial" ? "ban" : "alert")),
          h("div", {}, h("h3", {}, d.label || "Not processed"), h("p", {}, d.message))),
        d.status !== "error" && h("div", { class: "empties" }, ...["accounts", "liabilities", "income_streams", "expenses", "transfers"].map((k) => h("span", {}, `${k}: []`))),
      ),
    );
    if (gate) root.append(gate);
    const view = viewerCard(d);
    if (view) root.append(view);
    if (r.ocr?.text) root.append(ocrCard(r));
    return;
  }

  if (gate) root.append(gate);
  root.append(issuesCard(d));

  root.append(
    h(
      "div",
      { class: "toolbar" },
      h("div", { class: "tabs" },
        ...[["structured", "Structured"], ["json", "JSON"], ["ocr", "OCR text"], ...(state.source ? [["original", "Original document"]] : [])].map(([k, t]) =>
          h("button", { class: state.tab === k ? "on" : "", onclick: () => { state.tab = k; renderStage(); } }, t))),
      h("span", { class: "grow" }),
      state.tab === "structured" && h("label", { class: "empty-toggle" },
        h("input", { type: "checkbox", checked: state.showEmpty, onchange: (e) => { state.showEmpty = e.target.checked; renderStage(); } }), "Show empty fields"),
      state.source && state.tab !== "original" && h("button", { class: `btn${state.split ? " on" : ""}`, title: "Show the original document next to the data", onclick: () => { state.split = !state.split; renderStage(); } }, icon("layers", "sm"), "Side by side"),
      h("button", { class: "btn", onclick: (e) => copyJson(d, e.currentTarget) }, icon("copy", "sm"), "Copy"),
      h("button", { class: "btn", onclick: () => downloadJson(d, r) }, icon("download", "sm"), "Download"),
    ),
  );

  if (state.tab === "original") {
    const view = viewerCard(d);
    return root.append(view || notice("brand", "No original available", "The original file is not available for this result.", "eye"));
  }

  let content;
  if (state.tab === "json") content = h("div", { class: "card" }, h("pre", { class: "code" }, JSON.stringify(payload(d), null, 2)));
  else if (state.tab === "ocr") content = ocrCard(r);
  else content = h("div", { class: "card data" }, ...dataSections(d));

  const view = state.split ? viewerCard(d) : null;
  if (view) root.append(h("div", { class: "split" }, h("div", { class: "split-main" }, content), h("div", { class: "split-view" }, view)));
  else root.append(content);
}

/* ───────────────────────────── original document viewer ───────────────────────────── */

const IMG_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
const HTML_EXT = new Set(["html", "htm"]);

function viewKind(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "pdf") return "pdf";
  if (IMG_EXT.has(ext)) return "img";
  if (HTML_EXT.has(ext)) return "html";
  return "none"; // tiff, heic, docx, xlsx, pptx: browsers cannot show these inline
}

/** The raw file exactly as it was uploaded. For a bundle it opens at the selected document's first page. */
function viewerCard(d) {
  const src = state.source;
  if (!src) return null;
  const kind = viewKind(src.name);
  const page = d?.pages?.[0] || 1;

  let body;
  if (kind === "pdf") {
    body = h("iframe", { class: "viewer-frame", src: `${src.url}#page=${page}`, title: "Original document" });
  } else if (kind === "img") {
    body = h("div", { class: "viewer-img" }, h("img", { src: src.url, alt: `Original document: ${src.name}` }));
  } else if (kind === "html") {
    // sandbox="" = no scripts, no same-origin access: an uploaded page cannot touch this app.
    body = h("iframe", { class: "viewer-frame", src: src.url, sandbox: "", title: "Original document" });
  } else {
    body = h("div", { class: "viewer-none" },
      icon("file", "lg"),
      h("p", {}, "This file type cannot be previewed in the browser."),
      h("p", { class: "sub-note" }, "Word, Excel, PowerPoint and TIFF files have to be opened in their own app. The OCR text tab shows what was read from it."));
  }

  return h("div", { class: "card viewer" },
    h("div", { class: "viewer-head" },
      h("span", { class: "ico-sm" }, icon("file")),
      h("div", { class: "viewer-title" }, h("b", {}, src.name), h("small", {}, kind === "pdf" && d?.pages?.length ? `Opened at page ${page}` : "Original, as uploaded")),
      h("span", { class: "grow" }),
      h("a", { class: "btn", href: src.url, target: "_blank", rel: "noopener" }, icon("eye", "sm"), "Open"),
      h("a", { class: "btn", href: src.url, download: src.name }, icon("download", "sm"), "Save")),
    body);
}

function ocrCard(r) {
  return h("div", { class: "card" }, h("pre", { class: "code" }, r.ocr?.text || "(no text)"));
}

const payload = (d) => ({ document_type: d.document_type, pages: d.pages, status: d.status, data: d.data });

function copyJson(d, btn) {
  navigator.clipboard?.writeText(JSON.stringify(payload(d), null, 2)).then(() => {
    const old = btn.lastChild.textContent;
    btn.lastChild.textContent = "Copied";
    setTimeout(() => (btn.lastChild.textContent = old), 1200);
  });
}

function downloadJson(d, r) {
  const blob = new Blob([JSON.stringify(payload(d), null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `${(r.filename || "document").replace(/\.[^.]+$/, "")}.${d.document_type}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ───────────────────────────── validation card ───────────────────────────── */

function issuesCard(d) {
  const issues = d.issues || [];
  if (!issues.length) {
    return h("div", { class: "card issues" },
      h("div", { class: "allgood" }, icon("check"),
        `All ${d.checked_values ?? 0} amount${d.checked_values === 1 ? "" : "s"} were found in the document and the totals add up.`));
  }
  return h(
    "div",
    { class: "card issues" },
    h("div", { class: "section-title" }, h("span", { class: "ico" }, icon("shield")), h("h3", {}, `Review these (${issues.length})`), h("div", { class: "hairline" })),
    ...issues.map((i) => h("div", { class: "issue" }, icon("alert"), h("div", {}, i.path && h("code", {}, i.path), h("p", {}, i.message)))),
  );
}

/* ───────────────────────────── dynamic data renderer ───────────────────────────── */

const MONEY_KEY = /(amount|balance|total|price|payment|premium|value|proceeds|charge|paid|billed|allowed|debit|credit|subtotal|tax$|surcharge|adj|copay|due|benefit|max|used|basis|sweep|payoff|escrow|fee|limit|sales|debits|credits)/i;
const NOT_MONEY_KEY = /(count|days|rate|percentage|quantity|page|year|number|id$|code|line$|carton|weight|units|kwh|pages)/i;

const label = (k) => k.replace(/\[\d+\]/g, "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

const isEmpty = (v) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && v.every(isEmpty)) || (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(isEmpty));

function fmtMoney(n) {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function isMoneyKey(key) {
  const k = key.replace(/\[\d+\]/g, "").split(".").pop();
  return MONEY_KEY.test(k) && !NOT_MONEY_KEY.test(k);
}

/** One scalar value as a DOM node. */
function valueNode(v, key) {
  if (v === null || v === undefined || v === "") return h("span", { class: "nullv" }, "—");
  if (typeof v === "boolean") return h("span", { class: `bool ${v ? "t" : "f"}` }, v ? "Yes" : "No");
  if (typeof v === "number") {
    const money = isMoneyKey(key);
    return h("span", { class: `num${money ? " money" : ""}`, style: v < 0 ? "color:var(--debt)" : "" }, money ? fmtMoney(v) : String(v));
  }
  return h("span", {}, String(v));
}

/** Compact text for a value nested inside a table cell. */
function cellText(v) {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(cellText).filter(Boolean).join("; ");
  if (typeof v === "object") return Object.entries(v).filter(([, x]) => !isEmpty(x)).map(([k, x]) => `${label(k)}: ${cellText(x)}`).join(", ");
  return String(v);
}

function issueFor(path) {
  const list = state.result?.documents?.[state.doc]?.issues || [];
  return list.find((i) => i.path === path) || null;
}
function warnMark(issue) {
  return h("span", { class: "warnmark", title: issue.message }, "!");
}

function kvBlock(obj, base) {
  const entries = Object.entries(obj).filter(([, v]) => state.showEmpty || !isEmpty(v));
  const scalars = entries.filter(([, v]) => v === null || typeof v !== "object");
  const nested = entries.filter(([, v]) => v !== null && typeof v === "object");
  const out = [];

  if (scalars.length) {
    out.push(
      h("dl", { class: "kv", style: "margin:0" },
        ...scalars.map(([k, v]) => {
          const path = base ? `${base}.${k}` : k;
          const iss = issueFor(path);
          return h("div", { class: iss ? "flagged" : "" }, h("dt", {}, label(k)), h("dd", {}, valueNode(v, path), iss && warnMark(iss)));
        })),
    );
  }
  for (const [k, v] of nested) {
    const path = base ? `${base}.${k}` : k;
    out.push(h("div", { class: "sub" }, h("h4", {}, label(k)), Array.isArray(v) ? arrayBlock(v, path) : kvBlock(v, path)));
  }
  return h("div", {}, ...out);
}

function arrayBlock(arr, path) {
  const items = arr.filter((x) => state.showEmpty || !isEmpty(x));
  if (!items.length) return h("div", { class: "emptyline" }, "None");

  if (items.every((x) => x === null || typeof x !== "object")) {
    return h("div", { class: "chips", style: "margin:0" }, ...items.map((x) => h("span", { class: "chip" }, String(x))));
  }

  const rows = items.filter((x) => x && typeof x === "object" && !Array.isArray(x));
  const cols = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  const shown = cols.filter((k) => state.showEmpty || rows.some((r) => !isEmpty(r[k])));

  return h("div", { class: "tablewrap" },
    h("table", { class: "t" },
      h("thead", {}, h("tr", {}, h("th", {}, "#"), ...shown.map((k) => h("th", {}, label(k))))),
      h("tbody", {}, ...rows.map((r, i) => {
        const origIndex = arr.indexOf(r);
        const rowPath = `${path}[${origIndex}]`;
        const rowIss = issueFor(rowPath);
        return h("tr", {},
          h("td", { class: "idx" }, String(i + 1)),
          ...shown.map((k) => {
            const v = r[k];
            const cellPath = `${rowPath}.${k}`;
            const iss = issueFor(cellPath) || rowIss;
            const nestedVal = v !== null && typeof v === "object";
            const cls = typeof v === "number" ? `num${isMoneyKey(k) ? " money" : ""}` : typeof v === "boolean" ? `bool ${v ? "t" : "f"}` : v == null || v === "" ? "nullv" : "";
            return h("td", { class: `${cls}${iss ? " flagged" : ""}` },
              nestedVal ? cellText(v) : valueNode(v, k),
              iss && k === shown[0] && warnMark(iss));
          }));
      }))));
}

function section(title, node, opts = {}) {
  return h("div", { class: `sec${opts.extra ? " extra" : ""}` },
    h("div", { class: "section-title" },
      h("h3", {}, title, opts.count != null && h("span", { class: "count" }, ` · ${opts.count}`)),
      h("div", { class: "hairline" })),
    node);
}

function dataSections(d) {
  const data = d.data || {};
  const NOTES = new Set(["conflicts", "extraction_notes", "additional_fields"]);
  const out = [];

  // scalars first, as one "Details" block
  const scalars = Object.fromEntries(Object.entries(data).filter(([k, v]) => !NOTES.has(k) && (v === null || typeof v !== "object")));
  if (Object.values(scalars).some((v) => !isEmpty(v)) || state.showEmpty) out.push(section("Details", kvBlock(scalars, "")));

  for (const [k, v] of Object.entries(data)) {
    if (NOTES.has(k) || v === null || typeof v !== "object") continue;
    if (isEmpty(v) && !state.showEmpty) continue;
    out.push(section(label(k), Array.isArray(v) ? arrayBlock(v, k) : kvBlock(v, k), { count: Array.isArray(v) ? v.filter((x) => !isEmpty(x)).length : null }));
  }

  if (data.additional_fields?.some((x) => !isEmpty(x))) out.push(section("Additional fields", arrayBlock(data.additional_fields, "additional_fields"), { extra: true, count: data.additional_fields.length }));
  if (data.conflicts?.length) out.push(section("Conflicts inside the document", arrayBlock(data.conflicts, "conflicts")));
  if (data.extraction_notes) out.push(section("Notes", h("p", { style: "margin:0;font-size:13.5px;color:var(--ink-2)" }, data.extraction_notes)));

  if (!out.length) out.push(h("div", { class: "emptyline" }, "No fields were extracted."));
  return out;
}

/* ───────────────────────────── boot ───────────────────────────── */

async function boot() {
  setupDrop();
  render();
  renderFoot();
  try {
    const res = await fetch("/api/status");
    state.status = await res.json();
  } catch {
    state.status = null;
  }
  render();
  renderFoot();
}

boot();

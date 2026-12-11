"use strict";

/* ============================================================================
   finQ document processor.

   No framework. Every piece of text that came out of a document goes through
   `h()`, which writes it with textContent, so nothing inside a document can
   inject markup.

   The screens, the shell and every class string here are the parent product's
   (nuaig-financial-assessment-tool, apps/web). They are copied rather than
   reinterpreted, because this application exists to be folded back into that
   one: a component that drifted would be a difference somebody has to
   reconcile later. What is this application's own is the middle of the
   journey — reading a document, showing its working, and letting a reviewer
   accept or correct each figure.

   Nothing is stored. A household lives in this tab and leaves with it.
   ========================================================================= */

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

/* ───────────────────────────── state ───────────────────────────── */

const state = {
  status: null, // what the server can do: limits, categories, keys configured
  login: null,
  view: "overview", // overview | new | household | documents | review | record
  households: [],
  activeId: null,
  menu: false, // the user menu, top right
  flash: null, // { tone, text } — an upload refused, a sample already added
  seq: 0,
  reviewFilter: { q: "", type: "", sort: "oldest", show: "waiting" }, // the review home, across every resident
  queueHidden: false, // the document list beside a review
};

/**
 * One household's whole case.
 *
 * Everything to do with a household hangs off this: its documents, the
 * reviewer's decisions on them, the figures brought into the record. Several
 * can be open at once, because the overview is a list and a list of one is not
 * a list.
 */
function newHousehold(fields) {
  return {
    id: `p${++state.seq}`,
    ...fields,
    createdAt: new Date().toISOString(),
    files: [], // { id, name, url, endpoint, file, at, stage, result, rereading }
    decisions: {}, // documentId -> "approve" (shown as Verified) | "reject"
    notes: {}, // documentId -> the reviewer's note
    figDraft: {}, // documentId -> { ref: value | null } typed but not verified yet
    used: new Set(), // field keys the reviewer has brought into the record
    ticking: new Set(), // field keys ticked but not yet submitted
    tickLines: new Set(), // line items ticked, waiting for Confirm: "key::docId::ref"
    confirmedLines: new Set(), // line items the reviewer confirmed into the record
    confirmed: null, // the engine's answer using only the confirmed lines
    recordTab: null, // the feature tab open in the record's tick-off box
    rules: defaultRules(),
    base: null, // what the rules say on their own
    current: null, // with the reviewer's decisions and entries
    verifiedAt: null,
    tab: null, // the document open in the review
    reviewScreen: "list", // list | detail: the review has two screens
    error: null,
    evalSeq: 0,
    queue: Promise.resolve(),
  };
}

const hh = () => state.households.find((c) => c.id === state.activeId) || null;

function today() {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

const defaultRules = () => ({
  asOfDate: today(),
  incomeBasis: "gross",
  maxStatementAgeDays: 90,
  lookbackMonths: 60,
});

/* ───────────────────────── domain vocabulary ───────────────────────── */

const STAGES = { waiting: 4, check: 15, ocr: 35, classify: 60, extract: 80, validate: 92 };
const STAGE_TEXT = {
  waiting: "Waiting",
  check: "Checking file",
  ocr: "Reading",
  classify: "Identifying",
  extract: "Extracting",
  validate: "Validating",
};

/** How a document came out of validation. */
const VALIDATION = {
  accepted: ["good", "Passed"],
  needs_review: ["warn", "Needs attention"],
  rejected: ["bad", "Failed"],
  not_relevant: ["bad", "Invalid document"],
  error: ["bad", "Not processed"],
};

/** Why a field reads the way it does, once the documents have been counted. */
const FIELD_STATUS = {
  confirmed: ["good", "Read cleanly"],
  manual: ["accent", "Entered by you"],
  needs_review: ["warn", "Needs review"],
  conflict: ["bad", "Documents disagree"],
  not_found: ["neutral", "Not found"],
};

/**
 * The record, in the parent's sections.
 *
 * A section totals only where the figures share a unit and summing them means
 * something. Months and a Medicaid status do not total, and a column of
 * numbers with a meaningless figure at the foot of it teaches people to
 * ignore the foot of every column.
 */
const FIELD_ORDER = [
  "monthlyIncome",
  "liquidAssets",
  "monthlyLtcBenefit",
  "ltcMonthsRemaining",
  "homeEquity",
  "responsibleParty",
  "recentTransfers",
  "monthsSinceLargestTransfer",
  "plannedLengthOfStay",
  "medicaidStatus",
];

const FIELD_KEYS = FIELD_ORDER;

const MONEY_FIELDS = new Set([
  "monthlyIncome",
  "liquidAssets",
  "monthlyLtcBenefit",
  "homeEquity",
  "responsibleParty",
  "recentTransfers",
]);

const CARE_LEVELS = [
  ["independent_living", "Independent living"],
  ["assisted_living", "Assisted living"],
  ["memory_care", "Memory care"],
  ["skilled_nursing", "Skilled nursing"],
];

const MEDICAID_OPTIONS = [
  ["none", "None"],
  ["pending", "Pending"],
  ["enrolled", "Enrolled"],
  ["spend_down", "Spend down"],
  ["denied", "Denied"],
];

const STAGE_LABEL = {
  intake: "Intake",
  docs_pending: "Documents",
  under_review: "Under review",
  verified: "Verified",
};

/* ───────────────────────── formatting ───────────────────────── */

const humanise = (v) => {
  const t = String(v).replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const percent = (v) => `${Math.round(v * 1000) / 10}%`;

/** Whole dollars, for the record. Cents there are noise at these magnitudes. */
const dollars = (v) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/** To the cent, for a figure being checked against the document it came from. */
const cents = (v) =>
  `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function shown(key, value, exact) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") {
    if (!MONEY_FIELDS.has(key)) return String(value);
    return exact ? cents(value) : dollars(value);
  }
  return humanise(value);
}

function formatDate(value) {
  if (!value) return "Not yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not yet";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/* ───────────────────────── shared components ─────────────────────────
   The parent's Screen.tsx, as functions. One page heading, one place for
   actions, one gutter: nothing below this sets its own outer padding.
   ──────────────────────────────────────────────────────────────────── */

function Screen({ eyebrow, title, description, actions }, ...children) {
  return h(
    "main",
    { class: "min-w-0 flex-1 px-5 py-6 lg:px-7 lg:py-7" },
    h(
      "header",
      { class: "mb-6 flex flex-wrap items-end justify-between gap-4" },
      h(
        "div",
        { class: "min-w-0" },
        eyebrow
          ? h("p", { class: "font-mono text-[10px] font-semibold tracking-[0.15em] text-[var(--sp-ink-3)] uppercase" }, eyebrow)
          : null,
        h("h1", { class: "mt-1.5 text-[23px] leading-tight font-extrabold tracking-[-0.03em]" }, title),
        description
          ? h("p", { class: "mt-1.5 max-w-[62ch] text-[13px] leading-relaxed text-[var(--sp-ink-3)]" }, description)
          : null,
      ),
      actions ? h("div", { class: "flex items-center gap-2" }, actions) : null,
    ),
    ...children,
  );
}

/** A bordered block. Everything that is not a bare table lives in one. */
function Panel({ title, description, actions, lead, padded = true }, ...children) {
  return h(
    "section",
    { class: "overflow-hidden rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)]" },
    title
      ? h(
          "div",
          { class: "flex flex-wrap items-center justify-between gap-3 border-b border-[var(--sp-line-soft)] px-4 py-3" },
          h(
            "div",
            { class: "flex min-w-0 items-center gap-2.5" },
            lead || null,
            h(
              "div",
              { class: "min-w-0" },
              h("h2", { class: "text-[13px] font-bold" }, title),
              description ? h("p", { class: "mt-0.5 text-[11.5px] text-[var(--sp-ink-3)]" }, description) : null,
            ),
          ),
          actions || null,
        )
      : null,
    h("div", { class: padded ? "p-4" : "" }, ...children),
  );
}

const TONE_DOT = {
  accent: "bg-[var(--sp-accent)]",
  good: "bg-[var(--sp-good)]",
  warn: "bg-[var(--sp-warn)]",
  bad: "bg-[var(--sp-bad)]",
  neutral: "bg-[var(--sp-ink-3)]",
};

/**
 * A counted figure. Colour earns its place: the tone says what kind of number
 * this is, so a row of them can be read without the labels. Accent and
 * neutral leave the value in ink — a tinted number for "how many are there"
 * would be decoration.
 */
function Stat({ label, value, note, tone = "neutral" }) {
  const coloured = tone === "good" || tone === "warn" || tone === "bad";
  return h(
    "div",
    { class: "rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-4 py-3.5" },
    h(
      "p",
      { class: "flex items-center gap-1.5 font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" },
      h("span", { "aria-hidden": "true", class: `inline-block h-[6px] w-[6px] rounded-[2px] ${TONE_DOT[tone]}` }),
      label,
    ),
    h(
      "p",
      {
        class: coloured
          ? `mt-2 text-[23px] leading-none font-extrabold tracking-[-0.03em] tabular-nums ${tone === "good" ? "text-[var(--sp-good)]" : tone === "warn" ? "text-[var(--sp-warn)]" : "text-[var(--sp-bad)]"}`
          : "mt-2 text-[23px] leading-none font-extrabold tracking-[-0.03em] tabular-nums",
      },
      value,
    ),
    note ? h("p", { class: "mt-1.5 text-[11px] text-[var(--sp-ink-3)]" }, note) : null,
  );
}

const StatRow = (...kids) => h("div", { class: "mb-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4" }, ...kids);

const Th = (text, right) =>
  h(
    "th",
    {
      class: right
        ? "px-3.5 py-2.5 text-right font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase"
        : "px-3.5 py-2.5 text-left font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase",
    },
    text,
  );

function Td({ right, muted }, ...kids) {
  const base = right ? "px-3.5 py-2.5 text-right tabular-nums" : "px-3.5 py-2.5";
  return h("td", { class: muted ? `${base} text-[var(--sp-ink-3)]` : base }, ...kids);
}

const Row = (...kids) =>
  h("tr", { class: "border-b border-[var(--sp-line-soft)] last:border-b-0 hover:bg-[var(--sp-raise)]" }, ...kids);

const Table = (head, rows) =>
  h(
    "div",
    { class: "overflow-x-auto rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)]" },
    h(
      "table",
      { class: "w-full border-collapse text-[12.5px]" },
      h("thead", {}, h("tr", { class: "border-b border-[var(--sp-line)] bg-[var(--sp-raise)]" }, ...head)),
      h("tbody", {}, ...rows),
    ),
  );

const Empty = (title, body) =>
  h(
    "div",
    { class: "rounded-[13px] border border-dashed border-[var(--sp-line)] px-6 py-12 text-center" },
    h("p", { class: "text-[14px] font-bold" }, title),
    h("p", { class: "mx-auto mt-1.5 max-w-[48ch] text-[13px] text-[var(--sp-ink-3)]" }, body),
  );

const Facts = (items) =>
  h(
    "dl",
    { class: "grid gap-x-6 gap-y-3 sm:grid-cols-2" },
    ...items.map((item) =>
      h(
        "div",
        { class: "min-w-0" },
        h("dt", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, item.label),
        h("dd", { class: "mt-1 text-[13px] font-semibold break-words" }, item.value),
      ),
    ),
  );

const CHIP = {
  good: "bg-[var(--sp-good-soft)] text-[var(--sp-good)]",
  warn: "bg-[var(--sp-warn-soft)] text-[var(--sp-warn)]",
  bad: "bg-[var(--sp-bad-soft)] text-[var(--sp-bad)]",
  accent: "bg-[var(--sp-accent-soft)] text-[var(--sp-accent-ink)]",
  neutral: "bg-[var(--sp-raise)] text-[var(--sp-ink-3)]",
};

/** Semantic colour only. It never carries navigation or brand meaning. */
const Chip = ([tone, text]) =>
  h("span", { class: `inline-block rounded-md px-2 py-[3px] text-[10px] font-extrabold tracking-[0.03em] ${CHIP[tone]}` }, text);

const BTN_PRIMARY =
  "rounded-[10px] bg-[var(--sp-accent)] px-3.5 py-2.5 text-[12.5px] font-bold text-[var(--sp-on-accent)] hover:opacity-90 disabled:opacity-60";
const BTN_QUIET =
  "rounded-[10px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-2.5 text-[12.5px] font-bold text-[var(--sp-ink-2)] hover:bg-[var(--sp-raise)] disabled:opacity-60";
const BTN_GOOD =
  "rounded-[10px] bg-[var(--sp-good)] px-4 py-2.5 text-[12.5px] font-bold text-[var(--sp-canvas)] disabled:opacity-60";
const INPUT =
  "w-full min-w-0 rounded-[10px] border border-[var(--sp-line)] bg-[var(--sp-field)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--sp-ink)] placeholder:text-[var(--sp-ink-4)] hover:border-[var(--sp-ink-4)] focus:outline-2 focus:outline-offset-2 focus:outline-[var(--sp-accent)]";
const INPUT_SM =
  "w-full min-w-0 rounded-[9px] border border-[var(--sp-line)] bg-[var(--sp-field)] px-2.5 py-2 text-[12px] font-medium text-[var(--sp-ink)] placeholder:text-[var(--sp-ink-4)] hover:border-[var(--sp-ink-4)] focus:outline-2 focus:outline-offset-2 focus:outline-[var(--sp-accent)]";

const Alert = (tone, text) =>
  h(
    "p",
    {
      role: tone === "good" ? "status" : "alert",
      class:
        tone === "good"
          ? "rounded-[10px] border border-[var(--sp-good-soft)] bg-[var(--sp-good-soft)] px-3.5 py-2.5 text-[12px] font-semibold text-[var(--sp-good)]"
          : tone === "warn"
            ? "rounded-[10px] border border-[var(--sp-warn-line)] bg-[var(--sp-warn-soft)] px-3.5 py-2.5 text-[12px] font-semibold text-[var(--sp-warn)]"
            : "rounded-[10px] border border-[var(--sp-bad-soft)] bg-[var(--sp-bad-soft)] px-3.5 py-2.5 text-[12px] font-semibold text-[var(--sp-bad)]",
    },
    text,
  );

/* ───────────────────────── the journey ─────────────────────────
   Where a household has got to, derived rather than stored. Nothing writes a
   position: it is a reading of facts that already exist, so the rail cannot
   disagree with the record — which a stored status eventually always does.
   ────────────────────────────────────────────────────────────── */

const busy = (c) => c.files.some((f) => !f.result || f.rereading);
const reviewable = (c) => (c.base?.documents || []).filter((d) => d.extractedFields);
/** Only passed documents must be decided; the rest count only if approved. */
const waitingDocs = (c) => reviewable(c).filter((d) => d.decision === "accepted" && !c.decisions[d.id]);
const anyApproved = (c) => reviewable(c).some((d) => c.decisions[d.id] === "approve");
const used = (c, key) => [...c.confirmedLines].some((id) => id.startsWith(`${key}::`));
const usedCount = (c) => FIELD_KEYS.filter((k) => used(c, k)).length;

function stageOf(c) {
  if (c.verifiedAt) return "verified";
  if (!c.files.length) return "intake";
  if (busy(c) || waitingDocs(c).length) return "docs_pending";
  return "under_review";
}

/**
 * Figures a reviewer may bring into the record: present, not yet brought in,
 * and carried by at least one document they verified themselves. Extraction
 * is not confirmation, so a figure read off a statement nobody has looked at
 * is not offered here.
 */
function offeredFigures(c) {
  if (!c.current) return [];
  const out = [];
  for (const key of FIELD_KEYS) {
    const lines = lineItems(c, key).filter((l) => l.counted && !l.confirmed);
    if (lines.length) out.push({ key, label: c.current.qualification.fields[key].label, value: null, files: [...new Set(lines.map((l) => l.file))] });
  }
  return out;
}

/** Present, but resting on a document nobody has decided on, or one rejected. */
function blockedFigures(c) {
  if (!c.current) return [];
  const out = [];
  for (const key of FIELD_KEYS) {
    const f = c.current.qualification.fields[key];
    if (!f || f.value === null || f.value === undefined || used(c, key)) continue;
    if (offeredFigures(c).some((o) => o.key === key)) continue;
    const sources = f.sources.filter((s) => s.counted);
    const rejected = sources.some((s) => c.decisions[s.documentId] === "reject");
    out.push({
      key,
      label: f.label,
      value: f.value,
      files: [...new Set(sources.map((s) => s.filename))],
      why: rejected
        ? "Every document carrying this figure was rejected."
        : f.status === "manual"
          ? "Entered by hand rather than read from a document. Verify a document that shows it, or leave it out."
          : "The document it was read from has not been verified yet. Confirm that document and it will be offered here.",
    });
  }
  return out;
}

const blankFields = (c) =>
  !c.current ? [] : FIELD_KEYS.filter((k) => {
    const f = c.current.qualification.fields[k];
    return !f || f.value === null || f.value === undefined;
  });

function journey(c, active) {
  const docsDone = c.files.length > 0 && !busy(c) && waitingDocs(c).length === 0;
  const steps = [
    { key: "household", label: "Household", detail: "Created and identified", view: "household", done: true },
    {
      key: "documents",
      label: "Documents",
      detail: !c.files.length
        ? "None uploaded yet"
        : busy(c)
          ? "Still being read"
          : waitingDocs(c).length
            ? `${waitingDocs(c).length} to confirm`
            : `${reviewable(c).length} confirmed`,
      view: "documents",
      done: docsDone,
    },
    {
      key: "record",
      label: "Financial record",
      // What is true of the step, not what to do about it. A figure resting on
      // a document nobody has decided on is waiting on that document, and
      // calling it "to confirm" sends the reviewer to the wrong screen.
      detail: c.verifiedAt
        ? "Verified"
        : offeredFigures(c).length
          ? `${offeredFigures(c).length} figures to confirm`
          : usedCount(c)
            ? "Entered, not yet verified"
            : blockedFigures(c).length
              ? "Waiting on the documents"
              : "Nothing brought in yet",
      view: "record",
      done: Boolean(c.verifiedAt),
      blockedBy: c.files.length ? null : "Upload a document first",
    },
  ];

  return steps.map((step) => ({
    ...step,
    detail: step.blockedBy && !step.done ? step.blockedBy : step.detail,
    state: step.key === active ? "current" : step.done ? "done" : step.blockedBy ? "blocked" : "todo",
  }));
}

/**
 * The step's state as a shape, not only a colour: a tick for done, a filled
 * ring for the current step, a number for what is still ahead.
 */
function Marker(stepState, index) {
  const base =
    "relative z-10 mt-[1px] grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full border text-[10px] font-bold";
  if (stepState === "done") {
    const tick = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    tick.setAttribute("viewBox", "0 0 12 12");
    tick.setAttribute("class", "h-3 w-3");
    tick.setAttribute("fill", "none");
    tick.setAttribute("aria-hidden", "true");
    tick.innerHTML =
      '<path d="M2.5 6.4l2.3 2.3 4.7-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
    return h("span", { "aria-hidden": "true", class: `${base} border-[var(--sp-good)] bg-[var(--sp-good)] text-[var(--sp-canvas)]` }, tick);
  }
  if (stepState === "current") {
    return h(
      "span",
      { "aria-hidden": "true", class: `${base} border-[var(--sp-accent)] bg-[var(--sp-canvas)] text-[var(--sp-accent-ink)]` },
      h("span", { class: "h-[8px] w-[8px] rounded-full bg-[var(--sp-accent)]" }),
    );
  }
  return h("span", { "aria-hidden": "true", class: `${base} border-[var(--sp-line)] bg-[var(--sp-canvas)] text-[var(--sp-ink-3)]` }, index);
}

/**
 * One step of one household's application.
 *
 * A step is never hidden when it cannot be reached: a greyed step that says
 * why it is waiting is information, a missing one is a dead end.
 */
function ProspectFrame(c, { step, title, description, actions }, ...children) {
  const steps = journey(c, step);
  return h(
    "main",
    { class: "min-w-0 flex-1 px-5 py-6 lg:px-7 lg:py-7" },
    h(
      "div",
      { class: "mb-5 flex flex-wrap items-center justify-between gap-3" },
      h(
        "div",
        { class: "min-w-0" },
        h(
          "button",
          {
            type: "button",
            class: "font-mono text-[10px] font-semibold tracking-[0.15em] text-[var(--sp-ink-3)] uppercase hover:text-[var(--sp-ink-2)]",
            onclick: () => go("overview"),
          },
          "← Overview",
        ),
        h("h1", { class: "mt-1 truncate text-[23px] leading-tight font-extrabold tracking-[-0.03em]" }, c.fullName),
      ),
    ),
    h(
      "div",
      { class: "grid gap-5 lg:grid-cols-[minmax(12rem,15rem)_minmax(0,1fr)] lg:items-start" },
      h(
        "nav",
        { "aria-label": "Application journey", class: "lg:sticky lg:top-4 lg:self-start" },
        h("p", { class: "px-1 pb-2 font-mono text-[9px] font-semibold tracking-[0.15em] text-[var(--sp-ink-3)] uppercase" }, "Journey"),
        h(
          "ol",
          { class: "grid gap-0.5" },
          ...steps.map((s, i) => {
            const body = [
              Marker(s.state, i + 1),
              h(
                "span",
                { class: "min-w-0 flex-1 pt-[1px]" },
                h(
                  "span",
                  {
                    class:
                      s.state === "current"
                        ? "block truncate text-[12.5px] font-bold text-[var(--sp-accent-ink)]"
                        : s.state === "blocked"
                          ? "block truncate text-[12.5px] font-semibold text-[var(--sp-ink-3)]"
                          : "block truncate text-[12.5px] font-semibold text-[var(--sp-ink)]",
                  },
                  s.label,
                ),
                h("span", { class: "mt-0.5 block text-[11px] leading-snug text-[var(--sp-ink-3)]" }, s.detail),
              ),
            ];
            const shell = "relative flex items-start gap-2.5 rounded-[10px] px-1.5 py-2";
            const inner =
              s.state === "blocked"
                ? h("div", { class: shell }, ...body)
                : h(
                    "button",
                    {
                      type: "button",
                      "aria-current": s.state === "current" ? "step" : null,
                      class:
                        s.state === "current"
                          ? `${shell} w-full text-left bg-[var(--sp-accent-soft)]`
                          : `${shell} w-full text-left transition-colors duration-150 hover:bg-[var(--sp-raise)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]`,
                      onclick: () => go(s.view),
                    },
                    ...body,
                  );
            return h(
              "li",
              { class: "relative" },
              i < steps.length - 1
                ? h("span", { "aria-hidden": "true", class: "absolute top-[26px] left-[17px] h-[calc(100%-18px)] w-px bg-[var(--sp-line)]" })
                : null,
              inner,
            );
          }),
        ),
      ),
      h(
        "section",
        { class: "min-w-0" },
        h(
          "header",
          { class: "mb-4" },
          h("h2", { class: "text-[16px] font-extrabold tracking-[-0.02em]" }, title),
          description
            ? h("p", { class: "mt-1 max-w-[64ch] text-[12.5px] leading-relaxed text-[var(--sp-ink-3)]" }, description)
            : null,
        ),
        ...children,
        // The way on sits under the content, at the right, on every screen of the journey.
        actions ? h("div", { class: "mt-5 flex flex-wrap items-center justify-end gap-2" }, actions) : null,
      ),
    ),
  );
}

/* ───────────────────────── uploading ───────────────────────── */

function flash(tone, text) {
  state.flash = text ? { tone, text } : null;
}

const MAX_FILES = () => state.status?.limits.maxFiles ?? 10;

function full(c) {
  if (c.files.length < MAX_FILES()) return false;
  flash("bad", `Limit reached: ${MAX_FILES()} documents.`);
  return true;
}

function accept(c, file) {
  if (full(c)) return;
  const max = state.status?.limits.maxMbPerFile ?? 25;
  if (file.size > max * 1048576) return flash("bad", `${file.name} is larger than the ${max} MB limit.`);
  const body = new FormData();
  body.append("file", file);
  addFile(c, file.name, URL.createObjectURL(file), "/api/analyze", body);
}

function addSample(c, value) {
  const sample = state.status?.samples[Number(value)];
  if (!sample) return;
  const path = `${sample.set}/${encodeURIComponent(sample.name)}`;
  if (c.files.some((f) => f.url === `/api/sample/${path}`)) return flash("warn", `${sample.name} is already added.`);
  flash(null, null);
  if (full(c)) return;
  addFile(c, sample.name, `/api/sample/${path}`, `/api/analyze-sample/${path}`, null);
}

/**
 * Documents are read in parallel, a few at a time, rather than one after
 * another. The cap keeps the reading services (Azure's free tier above all)
 * from being flooded when many files are dropped at once.
 */
const PARALLEL_READS = 3;
let readsRunning = 0;
const readsWaiting = [];

function schedule(job) {
  return new Promise((resolve) => {
    readsWaiting.push(async () => {
      readsRunning++;
      try {
        await job();
      } finally {
        readsRunning--;
        pumpReads();
        resolve();
      }
    });
    pumpReads();
  });
}

function pumpReads() {
  while (readsRunning < PARALLEL_READS && readsWaiting.length) readsWaiting.shift()();
}

function addFile(c, name, url, endpoint, body) {
  const entry = {
    id: `${c.id}f${c.files.length + 1}_${Date.now()}`,
    name,
    url,
    endpoint,
    file: body?.get("file") || null,
    at: new Date().toISOString(),
    stage: "waiting",
    result: null,
  };
  c.files.push(entry);
  caseChanged(c);
  render();
  schedule(() => analyse(c, entry, endpoint, body)); // up to PARALLEL_READS at once
}

/** Send a file for analysis, report each stage, return the result. */
async function request(endpoint, body, onStage) {
  const res = await fetch(endpoint, { method: "POST", body });
  if (res.status === 401) {
    showSignIn();
    throw new Error("Please sign in again.");
  }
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

async function analyse(c, entry, endpoint, body) {
  if (!c.files.includes(entry)) return; // removed while it waited its turn
  try {
    entry.result = await request(endpoint, body, (stage) => {
      entry.stage = stage;
      renderInflight(c);
    });
  } catch (e) {
    entry.result = { filename: entry.name, status: "error", message: e.message, documents: [] };
  }
  entry.stage = null;
  renderInflight(c);
  await evaluate(c);
}

/** Have the model read one document again, as a category the reviewer chose. */
function readAgain(c, d, category) {
  const [fileId, index] = d.id.split("#");
  const entry = c.files.find((f) => f.id === fileId);
  if (!entry) return;
  entry.rereading = d.id;
  entry.categoryError = null;
  caseChanged(c);
  render();
  schedule(async () => {
    try {
      const body = new FormData();
      if (entry.file) body.append("file", entry.file);
      body.append("only", JSON.stringify({ category, pages: d.pages }));
      const result = await request(entry.endpoint, body, () => {});
      const fresh = result.documents?.[0];
      if (!fresh || fresh.status === "error") {
        throw new Error(fresh?.message || result.message || "The document could not be read again.");
      }
      const at = entry.result.documents.findIndex((x) => x.index === Number(index));
      const old = entry.result.documents[at];
      entry.result.documents[at] = {
        ...fresh,
        index: old.index,
        reviewerCategory: category || old.reviewerCategory,
        gate: { ...fresh.gate, summary: old.gate?.summary || null, category: old.gate?.category || null },
      };
      entry.result.status = entry.result.documents.some((x) => x.status === "ok") ? "ok" : fresh.status;
      delete c.decisions[d.id]; // it is a different reading: decide again
      delete c.figDraft[d.id];
    } catch (e) {
      entry.categoryError = { id: d.id, message: e.message };
    }
    entry.rereading = null;
    await evaluate(c);
  });
}

function removeFile(c, id) {
  const i = c.files.findIndex((f) => f.id === id);
  if (i < 0) return;
  const [gone] = c.files.splice(i, 1);
  if (gone.url.startsWith("blob:")) URL.revokeObjectURL(gone.url);
  for (const bag of [c.decisions, c.notes, c.figDraft]) {
    for (const key of Object.keys(bag)) if (key.startsWith(`${id}#`)) delete bag[key];
  }
  caseChanged(c);
  render();
  evaluate(c);
}

/* ───────────────────────── evaluation ───────────────────────── */

/** Anything that can change a figure withdraws an earlier verification. */
function caseChanged(c) {
  c.verifiedAt = null;
  c.used = new Set();
  c.ticking = new Set();
  c.tickLines = new Set(); // lines are chosen again after a change
  c.confirmedLines = new Set();
  c.confirmed = null;
}

async function post(body) {
  const res = await fetch("/api/evaluate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    showSignIn();
    throw new Error("Please sign in again.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status}).`);
  return json;
}

async function evaluate(c) {
  const mine = ++c.evalSeq;
  const analyses = c.files.filter((f) => f.result).map((f) => ({ id: f.id, result: f.result }));
  try {
    const { asOfDate, ...settings } = c.rules;
    const common = { analyses, asOfDate, settings };
    const base = await post(common);
    // If a document's result changed, an earlier decision on it no longer applies.
    for (const d of base.documents) {
      const before = c.base?.documents.find((x) => x.id === d.id);
      if (before && before.decision !== d.decision) delete c.decisions[d.id];
    }
    // A document that passed already counts, so approving it needs no override.
    // Overriding would also force an old statement's balance to count as current.
    const reviews = {};
    for (const d of base.documents) {
      const mineDecision = c.decisions[d.id];
      if (mineDecision === "reject") reviews[d.id] = "exclude";
      else if (mineDecision === "approve" && d.decision !== "accepted") reviews[d.id] = "approve";
    }
    const current = await post({ ...common, reviews });
    // What the record shows: the answer using only the lines the reviewer confirmed.
    let confirmed = null;
    if (c.confirmedLines.size) {
      const selection = {};
      for (const id of c.confirmedLines) {
        const [, docId, ref] = id.split("::");
        (selection[docId] ||= []).push(ref);
      }
      confirmed = await post({ ...common, reviews, selection });
    }
    if (mine !== c.evalSeq) return; // a newer request is on its way
    Object.assign(c, { base, current, confirmed, error: null });
  } catch (e) {
    if (mine !== c.evalSeq) return;
    c.error = e.message;
  }
  render();
}

/** Figures typed in the review only count once the document is verified. */
function commitDraft(c, id) {
  const [fileId, index] = id.split("#");
  const doc = c.files.find((f) => f.id === fileId)?.result.documents.find((x) => x.index === Number(index));
  const edits = { ...doc?.figureEdits };
  for (const [ref, value] of Object.entries(c.figDraft[id] || {})) {
    if (value === null) delete edits[ref];
    else edits[ref] = value;
  }
  if (doc) doc.figureEdits = Object.keys(edits).length ? edits : undefined;
  delete c.figDraft[id];
}

function decide(c, id, value) {
  if (value === "approve") commitDraft(c, id);
  else delete c.figDraft[id]; // a rejected document keeps its earlier figures
  c.decisions[id] = value;
  // Move on to the next document still waiting for a decision.
  const docs = c.base.documents;
  const at = docs.findIndex((d) => d.id === id);
  const next = [...docs.slice(at + 1), ...docs.slice(0, at)].find((d) => d.extractedFields && !c.decisions[d.id]);
  if (next) c.tab = next.id;
  caseChanged(c);
  evaluate(c);
}

/** Take a decision back, so the reviewer can change things and decide again. */
function reopen(c, id) {
  delete c.decisions[id];
  c.tab = id;
  caseChanged(c);
  evaluate(c);
}

/** Bring every counted line of these features into the record, or take them all out. */
function setUsed(c, keys, on) {
  for (const k of keys) {
    for (const l of lineItems(c, k)) {
      if (on && l.counted) c.confirmedLines.add(l.id);
      if (!on && l.key === k) c.confirmedLines.delete(l.id);
    }
  }
  for (const line of [...c.tickLines]) if (keys.includes(line.split("::")[0])) c.tickLines.delete(line);
  c.verifiedAt = null;
  evaluate(c);
}

/* ───────────────────────── navigation ───────────────────────── */

function go(view) {
  state.view = view;
  state.menu = false;
  render();
  $("#scroll")?.scrollTo(0, 0);
}

function openHousehold(id, view) {
  state.activeId = id;
  go(view || "household");
}

/* ───────────────────────── overview ───────────────────────── */

function renderOverview() {
  const rows = state.households;
  const docsToConfirm = rows.reduce((a, c) => a + waitingDocs(c).length, 0);
  const figuresToConfirm = rows.reduce((a, c) => a + offeredFigures(c).length, 0);
  const verified = rows.filter((c) => c.verifiedAt).length;
  // A verified record is finished, not waiting. canVerify answers "is anything
  // stopping this", which is also null once it has been verified.
  const readyToVerify = rows.filter((c) => !c.verifiedAt && canVerify(c) === null).length;

  const byStage = ["intake", "docs_pending", "under_review", "verified"].map((status) => ({
    status,
    label: STAGE_LABEL[status],
    count: rows.filter((c) => stageOf(c) === status).length,
  }));
  const widest = Math.max(1, ...byStage.map((s) => s.count));
  const recent = [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6);

  return Screen(
    {
      eyebrow: "Rogue Valley Manor",
      title: "Good to see you",
      description: "What is waiting on a person today, and how the community's pipeline looks behind it.",
      actions: h("button", { type: "button", class: BTN_PRIMARY, onclick: () => go("new") }, "Start an application"),
    },
    StatRow(
      Stat({ label: "In flight", value: rows.length, tone: "accent" }),
      Stat({ label: "Documents to confirm", value: docsToConfirm, tone: docsToConfirm ? "warn" : "neutral" }),
      Stat({ label: "Figures to confirm", value: figuresToConfirm, tone: figuresToConfirm ? "warn" : "neutral" }),
      Stat({ label: "Records verified", value: verified, tone: verified ? "good" : "neutral" }),
    ),
    h(
      "div",
      { class: "grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]" },
      Panel(
        { title: "Waiting on you", description: "Everything here is blocked until a person does something." },
        h(
          "div",
          { class: "grid gap-2" },
          Queue({
            label: "Confirm what was read from a document",
            count: docsToConfirm,
            tone: "warn",
            unit: "document",
            blank: "Every document has been confirmed.",
            onopen: () => {
              const c = rows.find((x) => waitingDocs(x).length);
              if (c) {
                c.reviewScreen = "list";
                openHousehold(c.id, "review");
              }
            },
          }),
          Queue({
            label: "Confirm a household's figures",
            count: figuresToConfirm,
            tone: "warn",
            unit: "figure",
            blank: "No figure is waiting to be brought into a record.",
            onopen: () => {
              const c = rows.find((x) => offeredFigures(x).length);
              if (c) openHousehold(c.id, "record");
            },
          }),
          Queue({
            label: "Verify a financial record",
            count: readyToVerify,
            tone: "good",
            unit: "household",
            blank: "No household has every figure confirmed yet.",
            onopen: () => {
              const c = rows.find((x) => !x.verifiedAt && canVerify(x) === null);
              if (c) openHousehold(c.id, "record");
            },
          }),
        ),
      ),
      Panel(
        { title: "Pipeline shape", description: "Where this community's households sit today." },
        rows.length === 0
          ? h("p", { class: "text-[12.5px] text-[var(--sp-ink-3)]" }, "Nothing in flight at this community yet.")
          : h(
              "dl",
              { class: "grid gap-2.5" },
              ...byStage.map((s) =>
                h(
                  "div",
                  { class: "grid gap-1" },
                  h(
                    "div",
                    { class: "flex items-baseline justify-between gap-2" },
                    h("dt", { class: "text-[12px] font-semibold text-[var(--sp-ink-2)]" }, s.label),
                    h("dd", { class: "font-mono text-[11.5px] font-semibold tabular-nums" }, s.count),
                  ),
                  // Proportional to the busiest stage, not to the total: the
                  // question this answers is where the work has piled up.
                  h(
                    "div",
                    { class: "h-1.5 overflow-hidden rounded-full bg-[var(--sp-mint-track)]", role: "presentation" },
                    h("div", { class: "h-full rounded-full bg-[var(--sp-accent)]", style: `width:${Math.round((s.count / widest) * 100)}%` }),
                  ),
                ),
              ),
            ),
      ),
    ),
    h(
      "section",
      { class: "mt-4" },
      Panel(
        { title: "Recently added", description: "The newest households at this community.", padded: false },
        recent.length === 0
          ? h(
              "div",
              { class: "p-4" },
              Empty(
                "Nobody yet",
                "Start an application and this community's first household appears here. Nothing is saved: it lives in this browser tab and leaves with it.",
              ),
            )
          : Table(
              [Th("Prospect"), Th("Care level"), Th("Documents"), Th("Figures"), Th("Added"), Th("Stage")],
              recent.map((c) => {
                const left = waitingDocs(c).length;
                const open = offeredFigures(c).length;
                return Row(
                  Td(
                    {},
                    h(
                      "button",
                      {
                        type: "button",
                        class: "font-bold text-[var(--sp-ink)] underline-offset-4 hover:underline",
                        onclick: () => openHousehold(c.id),
                      },
                      c.fullName,
                    ),
                  ),
                  Td({ muted: true }, humanise(c.careLevel)),
                  Td(
                    {},
                    !c.files.length
                      ? h("span", { class: "text-[var(--sp-ink-3)]" }, "None yet")
                      : left
                        ? h("span", { class: "font-semibold text-[var(--sp-warn)]" }, `${left} to confirm`)
                        : h("span", { class: "font-semibold text-[var(--sp-good)]" }, `${reviewable(c).length} confirmed`),
                  ),
                  Td(
                    {},
                    c.verifiedAt
                      ? h("span", { class: "font-semibold text-[var(--sp-good)]" }, "Verified")
                      : open
                        ? h("span", { class: "font-semibold text-[var(--sp-warn)]" }, `${open} to confirm`)
                        : h("span", { class: "text-[var(--sp-ink-3)]" }, "Not verified"),
                  ),
                  Td({ muted: true }, formatDate(c.createdAt)),
                  Td({}, h("span", { class: "font-semibold text-[var(--sp-ink-2)]" }, STAGE_LABEL[stageOf(c)])),
                );
              }),
            ),
      ),
    ),
    h(
      "p",
      { class: "mt-4 text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
      "Nothing on this screen is stored. Documents are read in memory and never written down, and closing this tab discards every household on it.",
    ),
  );
}

/** One queue of work, with somewhere to go. An empty one says so and stays quiet. */
function Queue({ label, count, tone, unit, blank, onopen }) {
  if (count === 0) {
    return h(
      "div",
      { class: "rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3" },
      h("p", { class: "text-[12.5px] font-semibold text-[var(--sp-ink-2)]" }, label),
      h("p", { class: "mt-0.5 text-[11.5px] text-[var(--sp-ink-3)]" }, blank),
    );
  }
  return h(
    "button",
    {
      type: "button",
      class:
        "flex w-full items-center gap-3 rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3 text-left transition-colors duration-150 hover:border-[var(--sp-accent-line)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]",
      onclick: onopen,
    },
    h(
      "span",
      {
        class:
          tone === "warn"
            ? "text-[21px] leading-none font-extrabold tabular-nums text-[var(--sp-warn)]"
            : "text-[21px] leading-none font-extrabold tabular-nums text-[var(--sp-good)]",
      },
      count,
    ),
    h(
      "span",
      { class: "min-w-0 flex-1" },
      h("span", { class: "block text-[12.5px] font-bold text-[var(--sp-ink)]" }, label),
      h("span", { class: "block text-[11.5px] text-[var(--sp-ink-3)]" }, count === 1 ? `1 ${unit}` : `${count} ${unit}s`),
    ),
    h("span", { "aria-hidden": "true", class: "text-[var(--sp-ink-3)]" }, "→"),
  );
}

/* ───────────────────────── start an application ───────────────────────── */

function renderNew() {
  const submit = (e) => {
    e.preventDefault();
    const form = e.target;
    const fullName = form.fullName.value.trim();
    if (!fullName) {
      state.newError = "Enter the resident's name.";
      return render();
    }
    const stateCode = form.stateCode.value.trim().toUpperCase();
    if (stateCode.length !== 2) {
      state.newError = "Use the two-letter state code.";
      return render();
    }
    state.newError = null;
    const c = newHousehold({
      fullName,
      careLevel: form.careLevel.value,
      stateCode,
      dob: form.dob.value || null,
      // Accepted and immediately forgotten: it is never sent anywhere and
      // never kept, so the record notes only that one was given.
      ssnOnFile: Boolean(form.ssn.value.trim()),
    });
    state.households.push(c);
    openHousehold(c.id, "household");
  };

  const Field = ({ name, label, hint, ...attrs }) =>
    h(
      "label",
      { class: "grid gap-1.5" },
      h("span", { class: "text-[12px] font-bold" }, label),
      h("input", { name, class: INPUT, ...attrs }),
      hint ? h("span", { class: "text-[11px] text-[var(--sp-ink-3)]" }, hint) : null,
    );

  return Screen(
    {
      eyebrow: "Rogue Valley Manor",
      title: "Start an application",
      description:
        "Create the household first. Their documents and figures hang off this record. Nothing here is written down: it lives in this browser tab only.",
    },
    h(
      "div",
      { class: "max-w-[42rem]" },
      Panel(
        { title: "Who is enquiring", description: "Only the name and the care level are needed to begin." },
        h(
          "form",
          { class: "grid gap-4", onsubmit: submit },
          state.newError ? Alert("bad", state.newError) : null,
          Field({
            name: "fullName",
            label: "Resident's full name",
            hint: "As it appears on their identification.",
            required: true,
            autofocus: true,
          }),
          h(
            "div",
            { class: "grid gap-4 sm:grid-cols-2" },
            h(
              "label",
              { class: "grid gap-1.5" },
              h("span", { class: "text-[12px] font-bold" }, "Care level"),
              h(
                "select",
                { name: "careLevel", class: INPUT, required: true },
                ...CARE_LEVELS.map(([v, t]) => h("option", { value: v, selected: v === "assisted_living" }, t)),
              ),
              h("span", { class: "text-[11px] text-[var(--sp-ink-3)]" }, "What they are enquiring about today. It can change."),
            ),
            Field({ name: "stateCode", label: "State", hint: "Two-letter code. Sets the rules that apply.", value: "NJ", maxlength: "2", required: true }),
          ),
          h(
            "div",
            { class: "grid gap-4 sm:grid-cols-2" },
            Field({ name: "dob", label: "Date of birth", hint: "Optional. For identification only — no calculation reads it.", type: "date" }),
            Field({
              name: "ssn",
              label: "Social security number",
              hint: "Optional. Never sent anywhere and never kept — the record notes only that one was given.",
              autocomplete: "off",
              placeholder: "000-00-0000",
            }),
          ),
          h(
            "div",
            { class: "mt-1 flex items-center gap-2" },
            h("button", { type: "submit", class: "rounded-[10px] bg-[var(--sp-accent)] px-4 py-2.5 text-[12.5px] font-bold text-[var(--sp-on-accent)] hover:opacity-90" }, "Start application"),
            h("button", { type: "button", class: BTN_QUIET, onclick: () => go("overview") }, "Cancel"),
          ),
        ),
      ),
    ),
  );
}

/* ───────────────────────── household ───────────────────────── */

function renderHousehold(c) {
  const f = (key) => c.confirmed?.qualification.fields[key];
  const live = (key) => (used(c, key) ? f(key)?.value ?? null : null);
  const assets = [live("liquidAssets"), live("homeEquity")].filter((v) => typeof v === "number");

  return ProspectFrame(
    c,
    {
      step: "household",
      title: "Household",
      description: `Added ${formatDate(c.createdAt)}. Nothing on these screens is written to a database — this household exists in this browser tab only.`,
      actions: h(
        "button",
        { type: "button", class: BTN_PRIMARY, "data-key": "household:documents", onclick: () => go("documents") },
        c.files.length ? "Go to documents" : "Add the first document",
      ),
    },
    h(
      "div",
      { class: "grid gap-4 xl:grid-cols-2" },
      Panel(
        { title: "Resident", description: "Identifying details, minimum necessary." },
        Facts([
          { label: "Name", value: c.fullName },
          { label: "Care level", value: humanise(c.careLevel) },
          { label: "State", value: c.stateCode },
          { label: "Stage", value: h("span", { class: "font-semibold text-[var(--sp-ink-2)]" }, STAGE_LABEL[stageOf(c)]) },
          { label: "Date of birth", value: c.dob || "Not recorded" },
          { label: "SSN given", value: c.ssnOnFile ? "Yes, not kept" : "No" },
        ]),
      ),
      Panel(
        {
          title: "At a glance",
          description: usedCount(c)
            ? `From ${reviewable(c).length} documents, read ${formatDate(c.createdAt)}`
            : "Nothing brought into the record yet",
        },
        usedCount(c)
          ? Facts([
              { label: "Total assets", value: assets.length ? dollars(assets.reduce((a, b) => a + b, 0)) : "—" },
              { label: "Monthly income", value: shown("monthlyIncome", live("monthlyIncome")) },
              { label: "Planned stay", value: live("plannedLengthOfStay") ? `${live("plannedLengthOfStay")} months` : "Not set" },
              {
                label: "Figures",
                value: c.verifiedAt
                  ? h("span", { class: "text-[var(--sp-good)]" }, "Verified")
                  : h("span", { class: "text-[var(--sp-warn)]" }, "Not yet verified"),
              },
            ])
          : // A brand-new household has no figures, and that is the expected
            // first state of every application rather than a fault.
            Empty(
              "No figures yet",
              "Upload the household's documents, confirm what was read from each one, and the figures appear here.",
            ),
      ),
    ),
  );
}

/* ───────────────────────── documents ───────────────────────── */

const isSupporting = (result) =>
  result?.status === "not_relevant" && result.documents?.every((d) => d.document_type === "power_of_attorney");

/** Status of an uploaded file: Needs review, Verified or Rejected. */
function fileTag(c, f) {
  if (isSupporting(f.result)) return ["neutral", "Supporting document"];
  const invalid = ["error", "rejected", "unreadable", "not_relevant", "not_financial"].includes(f.result.status);
  if (invalid) return ["bad", "Rejected"];
  const docs = reviewable(c).filter((d) => d.id.startsWith(`${f.id}#`));
  if (!docs.length || docs.some((d) => !c.decisions[d.id])) return ["warn", "Needs review"];
  return docs.some((d) => c.decisions[d.id] === "approve") ? ["good", "Verified"] : ["bad", "Rejected"];
}

/** OCR accuracy of a whole file: its documents' scores, weighted by words read. */
function fileOcr(f) {
  const scored = (f.result?.documents || []).map((d) => d.ocr).filter(Boolean);
  const words = scored.reduce((a, o) => a + o.words, 0);
  return words ? scored.reduce((a, o) => a + o.average * o.words, 0) / words : null;
}

function kindOf(c, f) {
  const docs = (c.base?.documents || []).filter((d) => d.id.startsWith(`${f.id}#`));
  const labels = [...new Set(docs.map((d) => (d.category === "other" ? d.documentLabel : d.categoryLabel)).filter(Boolean))];
  return labels.length ? labels.join(", ") : "Unclassified";
}

function openAtFile(c, fileId) {
  const doc = c.base?.documents.find((d) => d.id.startsWith(`${fileId}#`));
  if (!doc) return;
  c.tab = doc.id;
  c.reviewScreen = "detail"; // a named file goes straight to its review
  go("review");
}

/** The files still being read, with what the server is doing to each. */
function inflightList(c) {
  const working = c.files.filter((f) => !f.result || f.rereading);
  return h(
    "ul",
    { id: "inflight", class: working.length ? "mt-3 grid gap-1.5" : "" },
    ...working.map((f) =>
      h(
        "li",
        { class: "flex flex-wrap items-center gap-2.5 rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-2.5" },
        h("span", { class: "min-w-0 flex-1 truncate text-[12.5px] font-semibold", title: f.name }, f.name),
        h("span", { class: "font-mono text-[10.5px] text-[var(--sp-ink-4)]" }, f.rereading ? "Reading again" : STAGE_TEXT[f.stage] || "Working"),
        h(
          "span",
          { class: "h-1.5 w-28 overflow-hidden rounded-full bg-[var(--sp-mint-track)]" },
          h("span", { class: "block h-full rounded-full bg-[var(--sp-accent)]", style: `width:${STAGES[f.stage] || 10}%` }),
        ),
        h(
          "button",
          {
            type: "button",
            "aria-label": `Remove ${f.name}`,
            title: "Remove",
            class: "grid h-6 w-6 shrink-0 place-items-center rounded-[7px] text-[13px] text-[var(--sp-ink-4)] hover:bg-[var(--sp-raise)] hover:text-[var(--sp-ink)]",
            onclick: () => removeFile(c, f.id),
          },
          "×",
        ),
      ),
    ),
  );
}

/** Replace only the in-flight list, so typing elsewhere survives a progress tick. */
function renderInflight(c) {
  const node = $("#inflight");
  if (!node || state.view !== "documents" || c.id !== state.activeId) return render();
  node.replaceWith(inflightList(c));
}

function renderDocuments(c) {
  const rows = c.files.filter((f) => f.result);
  const left = waitingDocs(c).length;
  const limits = state.status?.limits;
  // Anything read and not yet verified or rejected. Confirm figures stays until there is none.
  const undecided = reviewable(c).filter((d) => !c.decisions[d.id]);

  const take = (list) => {
    flash(null, null);
    [...(list || [])].forEach((file) => accept(c, file));
    render();
  };

  const dropzone = h(
    "form",
    {
      class: "grid gap-2.5 rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] p-3.5",
      onsubmit: (e) => e.preventDefault(),
      ondragover: (e) => {
        e.preventDefault();
        e.currentTarget.classList.add("border-[var(--sp-accent)]");
      },
      ondragleave: (e) => e.currentTarget.classList.remove("border-[var(--sp-accent)]"),
      ondrop: (e) => {
        e.preventDefault();
        e.currentTarget.classList.remove("border-[var(--sp-accent)]");
        take(e.dataTransfer.files);
      },
    },
    h("h3", { class: "text-[12.5px] font-extrabold" }, "Add a document"),
    state.flash ? Alert(state.flash.tone, state.flash.text) : null,
    c.error ? Alert("bad", c.error) : null,
    h(
      "div",
      { class: "flex flex-wrap items-center gap-2.5" },
      h("input", {
        type: "file",
        id: "file",
        multiple: true,
        class:
          "min-w-0 flex-1 rounded-[9px] border border-[var(--sp-line)] bg-[var(--sp-field)] px-2.5 py-2 text-[12.5px] font-medium text-[var(--sp-ink)] file:mr-2.5 file:rounded-[7px] file:border-0 file:bg-[var(--sp-raise)] file:px-2.5 file:py-1.5 file:text-[12px] file:font-bold file:text-[var(--sp-ink-2)] hover:border-[var(--sp-ink-4)]",
        onchange: (e) => {
          take(e.target.files);
          e.target.value = "";
        },
      }),
      h(
        "button",
        {
          type: "button",
          class: "shrink-0 rounded-[10px] bg-[var(--sp-accent)] px-4 py-2.5 text-[12.5px] font-bold text-[var(--sp-on-accent)] hover:opacity-90",
          onclick: () => $("#file").click(),
        },
        "Upload and read",
      ),
    ),
    state.status?.samples?.length
      ? h(
          "label",
          { class: "flex flex-wrap items-center gap-2 text-[11px] font-semibold text-[var(--sp-ink-3)]" },
          "Or try a sample",
          h(
            "select",
            {
              class: "max-w-[18rem] rounded-[9px] border border-[var(--sp-line)] bg-[var(--sp-field)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--sp-ink)] hover:border-[var(--sp-ink-4)]",
              onchange: (e) => {
                addSample(c, e.target.value);
                e.target.value = "";
                render();
              },
            },
            h("option", { value: "" }, "Choose a test file…"),
            ...state.status.samples.map((s, i) => h("option", { value: String(i) }, s.name)),
          ),
        )
      : null,
    h(
      "p",
      { class: "text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
      limits
        ? `PDF, photo or scan, Word, Excel, PowerPoint or HTML, up to ${limits.maxMbPerFile} MB and ${limits.maxPagesPerFile} pages each, ${limits.maxFiles} files in all. You can drop files onto this panel. `
        : "PDF, photo or scan, Word, Excel, PowerPoint or HTML. You can drop files onto this panel. ",
      "Reading a document never changes this household's figures on its own: whatever is found is proposed, and a person confirms each figure.",
    ),
  );

  return ProspectFrame(
    c,
    {
      step: "documents",
      title: "Documents",
      description: rows.length
        ? left
          ? `${left} of ${reviewable(c).length} still need a person to confirm what was read from them.`
          : "Statements, returns and policies supporting this household's figures."
        : "Statements, returns and policies supporting this household's figures.",
      actions: [
        undecided.length
          ? h("button", { type: "button", class: BTN_PRIMARY, "data-key": "docs:confirm", onclick: () => { c.tab = (waitingDocs(c)[0] || undecided[0]).id; c.reviewScreen = "detail"; go("review"); } }, "Confirm figures")
          : // Every document has been decided and at least one verified: the way on.
            rows.length && anyApproved(c)
            ? h("button", { type: "button", class: BTN_PRIMARY, "data-key": "docs:to-record", onclick: () => go("record") }, "Go to financial record")
            : null,
      ],
    },
    dropzone,
    inflightList(c),
    rows.length === 0
      ? h(
          "div",
          { class: "mt-3" },
          Empty(
            "No documents yet",
            "Upload a statement, return or policy above. Each one is read, checked and put in the review queue — nothing it contains counts until you confirm it.",
          ),
        )
      : h(
          "div",
          { class: "mt-3" },
          Table(
            [Th("Document"), Th("Type"), Th("Status"), Th("Accuracy", true), Th("Added"), Th("")],
            rows.map((f) => {
              const [tone, text] = fileTag(c, f);
              const ocr = fileOcr(f);
              const openable = (c.base?.documents || []).some((d) => d.id.startsWith(`${f.id}#`));
              return Row(
                Td(
                  {},
                  // break-words, not break-all: a long filename should give
                  // way at its hyphens, not be chopped mid-word.
                  openable
                    ? h(
                        "button",
                        {
                          type: "button",
                          class: "text-left font-bold break-words text-[var(--sp-ink)] underline-offset-4 hover:underline",
                          title: "Open this document in the review",
                          onclick: () => openAtFile(c, f.id),
                        },
                        f.name,
                      )
                    : h("span", { class: "font-bold break-words" }, f.name),
                ),
                Td({ muted: true }, kindOf(c, f)),
                Td(
                  {},
                  h(
                    "span",
                    {
                      class:
                        tone === "good"
                          ? "font-semibold text-[var(--sp-good)]"
                          : tone === "warn"
                            ? "font-semibold text-[var(--sp-warn)]"
                            : tone === "bad"
                              ? "font-semibold text-[var(--sp-bad)]"
                              : "font-semibold text-[var(--sp-ink-3)]",
                    },
                    text,
                  ),
                ),
                Td({ right: true, muted: true }, ocr === null ? "—" : percent(ocr)),
                Td({ muted: true }, h("span", { class: "whitespace-nowrap" }, formatDate(f.at))),
                Td(
                  { right: true },
                  h(
                    "button",
                    {
                      type: "button",
                      "aria-label": `Remove ${f.name}`,
                      title: "Remove",
                      class: "grid h-6 w-6 place-items-center rounded-[7px] text-[13px] text-[var(--sp-ink-4)] hover:bg-[var(--sp-raise)] hover:text-[var(--sp-ink)]",
                      onclick: () => removeFile(c, f.id),
                    },
                    "×",
                  ),
                ),
              );
            }),
          ),
        ),
  );
}

/* ───────────────────────── document review ─────────────────────────
   Three panes, because reviewing is a run of near-identical decisions rather
   than a series of visits to separate pages: the queue stays on the left so
   the reviewer keeps their place, the figures sit in the middle where the
   work is, and the right-hand pane says why this document stopped for a
   person at all.
   ──────────────────────────────────────────────────────────────── */

/** What this document says about each field, each value listed once. */
function figuresOf(c, docId) {
  const out = [];
  const seen = new Set();
  for (const [key, f] of Object.entries(c.base.qualification.fields)) {
    for (const s of f.sources) {
      if (s.documentId !== docId || seen.has(s.ref)) continue;
      seen.add(s.ref);
      out.push({ key, label: f.label, ...s });
    }
  }
  return out;
}

const absolute = (v) => (typeof v === "number" ? Math.abs(v) : v);

/** Hold a typed value (null goes back to what was read). Nothing recalculates
    until the document is verified. */
function setFigure(c, d, f, value) {
  const mine = { ...c.figDraft[d.id] };
  const same = value === null ? !f.edited : value === absolute(f.amount);
  if (same) delete mine[f.ref];
  else mine[f.ref] = value;
  if (Object.keys(mine).length) c.figDraft[d.id] = mine;
  else delete c.figDraft[d.id];
  render();
}

function undoDraft(c, d, f) {
  const mine = { ...c.figDraft[d.id] };
  delete mine[f.ref];
  if (Object.keys(mine).length) c.figDraft[d.id] = mine;
  else delete c.figDraft[d.id];
  render();
}

const workingLine = (key, s) =>
  `${s.counted ? "Counted" : "Not counted"}: ${shown(key, s.counted && s.net != null ? s.net : s.amount, true)}${s.counted && s.net != null && s.net !== s.amount ? ` (statement ${shown(key, s.amount, true)})` : ""} · ${s.note || ""} (${s.filename})${s.edited ? " · edited by reviewer" : ""}`;

/** The working for one figure as it stands now, with the notes that apply. */
/** A plain sentence for why a figure is not in the totals. */
function whyNotCounted(c, d, now) {
  const note = (now.note || "").replace(/^[^:]*: (?=waiting|possible|same|older|partly|no |outside|commitment)/i, "");
  const text = note.toLowerCase();
  const date = (now.note || "").match(/\d{4}-\d{2}-\d{2}/)?.[0];
  if (c.decisions[d.id] === "reject") return "You rejected this document, so none of its figures are counted.";
  if (/waiting/.test(text)) {
    return !c.decisions[d.id] && d.decision === "accepted"
      ? "Waiting for you: this figure counts once you verify this document."
      : `This document did not pass its checks${d.reasons?.[0] ? ` (${d.reasons[0]})` : ""}, so its figures are held back until you verify it.`;
  }
  const excluded = (now.note || "").match(/Excluded: (.*)$/);
  if (excluded) return `Not counted, but listed so you can see it: ${excluded[1].charAt(0).toLowerCase()}${excluded[1].slice(1)}.`;
  if (/not an asset: it is already paying out/.test(text)) return "Not counted as an asset: it is already paying out, so its monthly payment belongs under Monthly income.";
  if (/possible duplicate \(no account number\)/.test(text)) return "Not added: there is no account number, so it could be the same account as one already counted.";
  if (/possible duplicate/.test(text)) return "Not added: it looks like the same income already counted from another source.";
  if (/same income, counted once|same transfer, counted once|same policy, counted once/.test(text)) return "Not added again: the same amount is already counted from another document.";
  if (/older or duplicate statement/.test(text)) return "Not counted: a newer statement of the same account is already used.";
  if (/policy maximum/.test(text)) return "Not counted: this is the most the policy could pay, not an amount actually being paid.";
  if (/net sale proceeds/.test(text)) return "Not counted: sale proceeds are shown for reference and do not change home equity.";
  if (/older commitment/.test(text)) return "Not counted: a newer commitment from the same person is used instead.";
  if (/commitment ended/.test(text)) return `Not counted: this commitment ended${date ? ` on ${date}` : ""}.`;
  if (/not signed/.test(text)) return "Not counted: the commitment is not signed.";
  if (/outside the look-back/.test(text)) return "Not counted: the transfer is outside the look-back period.";
  if (/no date could be read/.test(text)) return "Not counted: no date could be read, so it cannot be placed in the look-back period.";
  if (text === "older") return "Not counted: a newer accepted document is used for this figure.";
  return now.note ? `Not counted: ${now.note.replace(/^[^:]*: /, "")}.` : "Not counted: it is not used for any total.";
}

function workingFor(c, d, f) {
  const field = c.current.qualification.fields[f.key];
  const lines = field.sources.filter((s) => s.documentId === d.id && s.ref === f.ref);
  if (c.decisions[d.id] === "reject" || !lines.length) {
    const note = c.decisions[d.id] === "reject" ? "You rejected this document" : "Not used";
    return { counted: false, line: workingLine(f.key, { ...f, counted: false, note }), notes: [], why: c.decisions[d.id] === "reject" ? whyNotCounted(c, d, {}) : "Not counted: this figure is not used for any total." };
  }
  const now = lines.find((s) => s.counted) || lines[0];
  // A note that names another source belongs to that source, not to this one.
  const name = (s) => (s.note || "").split(": ")[0];
  const others = field.sources.map(name).filter((n) => n && n !== name(now));
  const notes = field.notes.filter((n) => (name(now) && n.includes(name(now))) || !others.some((o) => n.includes(o)));
  // "waiting" alone does not say why, so add the document's own reason.
  return { counted: now.counted, line: workingLine(f.key, now), notes, why: now.counted ? null : whyNotCounted(c, d, now) };
}

/**
 * One figure as the reviewer meets it: the number the totals use, in a box
 * they can correct, beside the working that produced it.
 *
 * The working is not decoration. A reviewer confirms a number by reading the
 * phrase the machine read; without it they are only agreeing with something
 * that looks confident.
 */
function figureCard(c, d, f) {
  const kind = f.ref.split(".")[0];
  const locked = Boolean(c.decisions[d.id]);
  const counted = absolute(f.amount); // what the totals use now
  const was = absolute(f.originalAmount);
  const draft = c.figDraft[d.id]?.[f.ref]; // undefined: nothing typed
  const pending = draft !== undefined;
  const now = !pending ? counted : draft === null ? (f.edited ? was : counted) : draft;
  const working = workingFor(c, d, f);

  const attrs = {
    "aria-label": `${f.label}: ${f.note || ""}`,
    "data-key": `figure:${d.id}:${f.ref}`,
    disabled: locked,
  };

  let input;
  if (kind === "medicaid") {
    input = h(
      "select",
      { ...attrs, class: INPUT_SM, onchange: (e) => setFigure(c, d, f, e.target.value) },
      ...MEDICAID_OPTIONS.map(([v, t]) => h("option", { value: v, selected: now === v }, t)),
    );
  } else {
    const text = typeof now !== "number" ? "" : kind === "stay" ? String(now) : now.toFixed(2);
    input = h("input", {
      ...attrs,
      class: `${INPUT_SM} text-right tabular-nums`,
      inputmode: "decimal",
      value: text,
      placeholder: "Not read",
      onchange: (e) => {
        const raw = e.target.value.replace(/[$,\s]/g, "");
        if (raw === "") return setFigure(c, d, f, null); // empty goes back to what was read
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || (kind === "stay" && (!Number.isInteger(n) || n === 0))) {
          e.target.value = text;
          flash("bad", "Enter a number that is zero or more.");
          return render();
        }
        flash(null, null);
        setFigure(c, d, f, n);
      },
    });
  }

  return h(
    "article",
    {
      class: working.counted
        ? "rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3"
        : "rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3 opacity-70",
    },
    h(
      "div",
      { class: "flex flex-wrap items-baseline justify-between gap-2" },
      h("p", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, f.label),
      Chip(working.counted ? ["good", "Counted"] : ["neutral", "Not counted"]),
    ),
    h(
      "div",
      { class: "mt-2 flex items-center gap-2" },
      kind === "stay" || kind === "medicaid" ? null : h("span", { class: "font-mono text-[13px] font-bold text-[var(--sp-ink-3)]" }, "$"),
      h("span", { class: "max-w-[13rem] flex-1" }, input),
      kind === "stay" ? h("span", { class: "text-[11.5px] font-semibold text-[var(--sp-ink-3)]" }, "months") : null,
    ),
    h("p", { class: "mt-2 border-l-2 border-[var(--sp-line)] pl-2.5 text-[11.5px] leading-relaxed text-[var(--sp-ink-2)] italic" }, working.line),
    working.why
      ? h("p", { class: "mt-2 rounded-[9px] border border-[var(--sp-warn-line)] bg-[var(--sp-warn-soft)] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[var(--sp-ink-2)]" }, h("strong", { class: "font-bold" }, "Why not counted: "), working.why)
      : null,
    ...working.notes.map((n) => h("p", { class: "mt-1 pl-3 text-[11px] leading-relaxed text-[var(--sp-ink-3)]" }, n)),
    pending
      ? h(
          "p",
          { class: "mt-1.5 text-[11px] font-semibold text-[var(--sp-accent-ink)]" },
          `Changed · was ${counted === null ? "blank" : shown(f.key, counted, true)} · counts after you verify `,
          h("button", { type: "button", class: "underline underline-offset-2", onclick: () => undoDraft(c, d, f) }, "Undo"),
        )
      : f.edited
        ? h(
            "p",
            { class: "mt-1.5 text-[11px] font-semibold text-[var(--sp-accent-ink)]" },
            `Edited · was ${was === null ? "blank" : shown(f.key, was, true)} `,
            locked ? null : h("button", { type: "button", class: "underline underline-offset-2", onclick: () => setFigure(c, d, f, null) }, "Undo"),
          )
        : null,
  );
}

function docMark(c, d) {
  const mine = c.decisions[d.id];
  // The same words the Documents screen uses: Verified, Needs review, Rejected.
  if (mine === "approve") return ["good", "Verified"];
  if (mine === "reject") return ["bad", "Rejected"];
  if (d.decision === "not_relevant" && d.category === "power_of_attorney") return ["neutral", "Supporting document"];
  return d.extractedFields ? ["warn", "Needs review"] : ["bad", "Rejected"];
}

/* ───────────── review, screen one: the documents waiting for you ───────────── */

const ICON_INBOX =
  '<svg viewBox="0 0 24 24" class="h-[14px] w-[14px]" aria-hidden="true" fill="none"><path d="M4 13l2.2-7a1.5 1.5 0 0 1 1.4-1h8.8a1.5 1.5 0 0 1 1.4 1L20 13v5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18v-5zm0 0h4.5l1 2.5h5l1-2.5H20" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>';
const ICON_DOC =
  '<svg viewBox="0 0 24 24" class="h-[18px] w-[18px]" aria-hidden="true" fill="none"><path d="M7 3.5h6.5L18 8v11.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M13 3.5V8h4.5M9 12.5h6M9 16h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_WARN =
  '<svg viewBox="0 0 24 24" class="h-[11px] w-[11px] shrink-0" aria-hidden="true" fill="none"><path d="M12 4.2 21 19.5H3L12 4.2z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4.2M12 17v.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const ICON_CHEVRON =
  '<svg viewBox="0 0 12 12" class="h-3 w-3" aria-hidden="true" fill="none"><path d="M4 1.5 8.5 6 4 10.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ICON_PANEL_CLOSE =
  '<svg viewBox="0 0 24 24" class="h-[21px] w-[21px]" aria-hidden="true" fill="none"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" stroke="currentColor" stroke-width="1.6"/><path d="M9.5 4.5v15M16.5 10l-2.5 2 2.5 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_PANEL_OPEN =
  '<svg viewBox="0 0 24 24" class="h-[21px] w-[21px]" aria-hidden="true" fill="none"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" stroke="currentColor" stroke-width="1.6"/><path d="M9.5 4.5v15M13.5 10l2.5 2-2.5 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** A fixed icon from the strings above. Never built from document text. */
function icon(markup, className) {
  const span = h("span", { class: className || "inline-flex shrink-0" });
  span.innerHTML = markup;
  return span;
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** What a reviewer should be told about a document: its own status, not the file's. */
function reviewState(c, d) {
  const mine = c.decisions[d.id];
  if (mine === "approve") return { key: "verified", chip: ["good", "Verified"] };
  if (mine === "reject") return { key: "rejected", chip: ["bad", "Rejected"] };
  return { key: "waiting", chip: ["warn", "Needs review"] };
}

const confidenceLabel = (v) => (v >= 0.9 ? ["High", "good"] : v >= 0.8 ? ["Medium", "warn"] : ["Low", "bad"]);
const BAR_TONE = { good: "bg-[var(--sp-good)]", warn: "bg-[var(--sp-warn)]", bad: "bg-[var(--sp-bad)]" };
const TEXT_TONE = { good: "text-[var(--sp-good)]", warn: "text-[var(--sp-warn)]", bad: "text-[var(--sp-bad)]" };

function kindName(d) {
  return d.category === "other" ? d.documentLabel || "Other document" : d.categoryLabel;
}

function reviewList() {
  const f = state.reviewFilter;
  // Every document of every resident, each remembering whose it is.
  const docs = state.households.flatMap((x) => (x.base?.documents || []).map((d) => ({ ...d, _c: x })));
  const ownerOf = (d) => d._c;
  const entryOf = (d) => ownerOf(d).files.find((x) => x.id === d.id.split("#")[0]);
  const stamp = (d) => new Date(entryOf(d)?.at || 0).getTime();
  const accuracy = (d) => d.ocr?.average ?? null;
  const reasonsOf = (d) => (d.decision === "accepted" ? [] : [...(d.reasons || []), ...(d.warnings || [])]);

  const waiting = docs.filter((d) => d.extractedFields && reviewState(ownerOf(d), d).key === "waiting");
  const residents = new Set(waiting.map((d) => ownerOf(d).id)).size;
  // Every document type is offered, whether or not a document of that type is here yet.
  const types = state.status?.categories?.length
    ? state.status.categories.map((x) => [x.key, x.label])
    : [...new Map(docs.map((d) => [d.category, kindName(d)])).entries()];

  const matches = (d) => {
    const st = reviewState(ownerOf(d), d).key;
    if (f.show === "waiting" && !(d.extractedFields && st === "waiting")) return false;
    if (f.show !== "waiting" && f.show !== "all" && (!d.extractedFields || st !== f.show)) return false;
    if (f.type && d.category !== f.type) return false;
    const q = f.q.trim().toLowerCase();
    if (q && ![ownerOf(d).fullName, d.filename, kindName(d), ...reasonsOf(d)].join(" ").toLowerCase().includes(q)) return false;
    return true;
  };
  const order = {
    oldest: (a, b) => stamp(a) - stamp(b),
    newest: (a, b) => stamp(b) - stamp(a),
    lowest: (a, b) => (accuracy(a) ?? 2) - (accuracy(b) ?? 2),
    highest: (a, b) => (accuracy(b) ?? -1) - (accuracy(a) ?? -1),
    name: (a, b) => a.filename.localeCompare(b.filename),
  }[f.sort];

  const open = (d) => {
    const owner = ownerOf(d);
    state.activeId = owner.id;
    owner.tab = d.id;
    owner.reviewScreen = "detail";
    render();
    $("#scroll")?.scrollTo(0, 0);
  };

  const row = (d) => {
    const { chip } = reviewState(ownerOf(d), d);
    const acc = accuracy(d);
    const [level, tone] = acc === null ? [null, null] : confidenceLabel(acc);
    const reasons = reasonsOf(d);
    return h(
      "button",
      {
        type: "button",
        "data-key": `open:${d.id}`,
        onclick: () => open(d),
        class:
          "flex w-full flex-wrap items-center gap-3.5 rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-4 py-3.5 text-left transition-colors duration-150 hover:border-[var(--sp-ink-4)] hover:bg-[var(--sp-field)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]",
      },
      icon(ICON_DOC, "grid h-10 w-10 shrink-0 place-items-center rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-raise)] text-[var(--sp-ink-3)]"),
      h(
        "div",
        { class: "min-w-0 flex-1" },
        h(
          "div",
          { class: "flex flex-wrap items-center gap-2" },
          h("span", { class: "break-all text-[14px] font-extrabold tracking-[-0.01em]" }, d.filename),
          d.extractedFields ? null : Chip(docMark(ownerOf(d), d)),
        ),
        h(
          "p",
          { class: "mt-1 text-[12.5px] text-[var(--sp-ink-3)]" },
          h("span", { class: "font-semibold text-[var(--sp-ink)]" }, ownerOf(d).fullName),
          ` · ${kindName(d)}`,
          entryOf(d)?.at ? ` · ${ago(entryOf(d).at)}` : "",
        ),
        reasons.length
          ? h(
              "div",
              { class: "mt-2 flex flex-wrap gap-1.5" },
              ...reasons.map((r) =>
                h(
                  "span",
                  { class: "inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--sp-warn-line)] bg-[var(--sp-warn-soft)] px-2.5 py-[3px] text-[11.5px] font-semibold text-[var(--sp-warn)]" },
                  icon(ICON_WARN),
                  h("span", { class: "min-w-0" }, r),
                ),
              ),
            )
          : null,
      ),
      h(
        "div",
        { class: "ml-auto flex items-center gap-3.5" },
        acc === null
          ? h("span", { class: "text-[11.5px] text-[var(--sp-ink-4)]" }, "No accuracy score")
          : h(
              "div",
              { class: "flex items-center gap-2.5", title: "Extraction accuracy: how well the document was read" },
              h("div", { class: "h-1.5 w-28 overflow-hidden rounded-full bg-[var(--sp-mint-track)]" }, h("div", { class: `h-full rounded-full ${BAR_TONE[tone]}`, style: `width:${Math.round(acc * 100)}%` })),
              h(
                "div",
                { class: "w-10 text-center leading-tight" },
                h("p", { class: `text-[13px] font-extrabold tabular-nums ${TEXT_TONE[tone]}` }, `${Math.round(acc * 100)}%`),
                h("p", { class: "text-[10.5px] font-semibold text-[var(--sp-ink-3)]" }, level),
              ),
            ),
        d.extractedFields ? Chip(chip) : null,
        icon(ICON_CHEVRON, "inline-flex text-[var(--sp-ink-4)]"),
      ),
    );
  };

  const rowsBox = h("div", { class: "mt-3 grid gap-2.5", "aria-live": "polite" });
  const count = h("p", { class: "mt-4 text-[13px] text-[var(--sp-ink-3)]" });
  const paint = () => {
    const shownDocs = docs.filter(matches).sort(order);
    count.textContent = `Showing ${shownDocs.length} of ${docs.length} document${docs.length === 1 ? "" : "s"}`;
    rowsBox.replaceChildren(
      ...(shownDocs.length
        ? shownDocs.map(row)
        : [
            Empty(
              f.show === "waiting" && !waiting.length ? "Nothing is waiting for you" : "No documents match",
              f.show === "waiting" && !waiting.length
                ? "Every document has been decided. Choose All documents to see them again."
                : "Try a different search, document type or status.",
            ),
          ]),
    );
  };

  const field = (label, control) =>
    h("label", { class: "grid gap-1.5" }, h("span", { class: "text-[12.5px] font-bold text-[var(--sp-ink)]" }, label), control);
  const select = (key, options) =>
    h(
      "select",
      {
        class: INPUT,
        "data-key": `filter:${key}`,
        onchange: (e) => {
          f[key] = e.target.value;
          paint();
        },
      },
      ...options.map(([value, text]) => h("option", { value, selected: f[key] === value }, text)),
    );

  paint();
  const left = waiting.length;
  return Screen(
    {
      eyebrow: "All residents",
      title: "Document review",
      description: "Open a document to check what was read from it, then verify or reject it.",
    },
    Panel(
      {
        title: "Waiting for you",
        description: `${left} document${left === 1 ? "" : "s"} across ${residents} resident${residents === 1 ? "" : "s"} · ${docs.length} in all`,
        actions: h(
          "span",
          { class: "inline-flex items-center gap-1.5 rounded-full border border-[var(--sp-line)] bg-[var(--sp-raise)] px-3 py-1.5 text-[12.5px] font-bold text-[var(--sp-ink-2)]", title: "Waiting for you" },
          icon(ICON_INBOX),
          left,
        ),
      },
      h(
        "div",
        { class: "grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]" },
        field(
          "Find a document",
          h("input", {
            class: INPUT,
            type: "search",
            value: f.q,
            placeholder: "Resident, filename, type or review reason…",
            "data-key": "filter:q",
            oninput: (e) => {
              f.q = e.target.value;
              paint();
            },
          }),
        ),
        field("Document type", select("type", [["", "All document types"], ...types])),
        field("Show", select("show", [["waiting", "Waiting for you"], ["verified", "Verified"], ["rejected", "Rejected"], ["all", "All documents"]])),
        field("Sort by", select("sort", [["oldest", "Oldest upload first"], ["newest", "Newest upload first"], ["lowest", "Lowest accuracy first"], ["highest", "Highest accuracy first"], ["name", "File name A to Z"]])),
      ),
      count,
      rowsBox,
    ),
  );
}

/** The review home: every resident's documents in one list. */
function reviewHome() {
  const any = state.households.some((x) => (x.base?.documents || []).length);
  if (any) return reviewList();
  const working = state.households.some(busy);
  return Screen(
    { eyebrow: "All residents", title: "Document review", description: "Statements, returns and policies that have been read automatically and are waiting for a person to confirm what was taken from them." },
    Empty(
      working ? "Still reading" : "Nothing to review",
      working ? "Each document appears here as soon as it has been read." : "Uploaded documents appear here when extraction finishes, for every resident.",
    ),
  );
}

function renderReview(c) {
  const docs = c.base?.documents || [];
  if (!docs.length) {
    return Screen(
      {
        eyebrow: c.fullName,
        title: "Document review",
        description:
          "Statements, returns and policies that have been read automatically and are waiting for a person to confirm what was taken from them.",
      },
      Empty(
        busy(c) ? "Still reading" : "Nothing to review",
        busy(c)
          ? "Each document appears here as soon as it has been read."
          : "Uploaded documents appear here when extraction finishes, and leave it once a reviewer has confirmed or corrected every figure.",
      ),
    );
  }


  if (!docs.some((d) => d.id === c.tab)) c.tab = (waitingDocs(c)[0] || docs[0]).id;
  const selected = docs.find((d) => d.id === c.tab);
  const at = docs.findIndex((d) => d.id === c.tab);
  const left = waitingDocs(c).length;
  const more = c.files.filter((f) => !f.result).length;

  const queue = h(
    "nav",
    {
      "aria-label": "Review queue",
      class: "grid max-h-[calc(100vh-13rem)] content-start gap-1 overflow-y-auto rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-raise)] p-2",
    },
    ...docs.map((d) => {
      const current = d.id === c.tab;
      const [tone, text] = docMark(c, d);
      return h(
        "button",
        {
          type: "button",
          "aria-current": current ? "true" : null,
          class: current
            ? "block w-full rounded-[9px] border border-[var(--sp-accent-line)] bg-[var(--sp-accent-soft)] px-2.5 py-2 text-left transition-colors duration-150"
            : "block w-full rounded-[9px] border border-transparent px-2.5 py-2 text-left transition-colors duration-150 hover:bg-[var(--sp-canvas)]",
          onclick: () => {
            c.tab = d.id;
            render();
          },
        },
        h(
          "p",
          { class: current ? "truncate text-[12px] font-bold text-[var(--sp-accent-ink)]" : "truncate text-[12px] font-semibold text-[var(--sp-ink)]" },
          d.filename,
        ),
        h(
          "p",
          { class: "mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[var(--sp-ink-3)]" },
          h("span", {}, d.category === "other" ? d.documentLabel || "Other document" : d.categoryLabel),
          h(
            "span",
            {
              class:
                tone === "good"
                  ? "font-semibold text-[var(--sp-good)]"
                  : tone === "warn"
                    ? "font-semibold text-[var(--sp-warn)]"
                    : tone === "bad"
                      ? "font-semibold text-[var(--sp-bad)]"
                      : "font-semibold text-[var(--sp-ink-4)]",
            },
            `· ${text}`,
          ),
        ),
      );
    }),
  );

  const toggleList = () => {
    state.queueHidden = !state.queueHidden;
    render();
  };
  const iconBtn = (markup, label) =>
    h(
      "button",
      {
        type: "button",
        "data-key": "review:toggle-list",
        "aria-label": label,
        title: label,
        "aria-expanded": state.queueHidden ? "false" : "true",
        class:
          "grid h-9 w-9 shrink-0 place-items-center rounded-[10px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] text-[var(--sp-ink-2)] hover:bg-[var(--sp-raise)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]",
        onclick: toggleList,
      },
      icon(markup, "inline-flex"),
    );

  const step = (to) =>
    h(
      "button",
      {
        type: "button",
        "aria-label": to < at ? "Previous document" : "Next document",
        title: to < at ? "Previous document" : "Next document",
        disabled: to < 0 || to >= docs.length,
        class:
          "grid h-7 w-7 place-items-center rounded-[8px] border border-[var(--sp-line)] text-[12px] font-bold text-[var(--sp-ink-2)] hover:bg-[var(--sp-raise)] disabled:opacity-40",
        onclick: () => {
          c.tab = docs[to].id;
          render();
        },
      },
      to < at ? "←" : "→",
    );

  return Screen(
    {
      eyebrow: c.fullName,
      title: "Document review",
      description: [
        left ? `${left} waiting for a person to confirm what was read from them.` : "Every passed document has been decided.",
        more ? ` ${more} more still being read.` : "",
      ].join(""),
      actions: [
        h("button", { type: "button", class: BTN_QUIET, "data-key": "review:list", onclick: () => { c.reviewScreen = "list"; render(); $("#scroll")?.scrollTo(0, 0); } }, "← All documents"),
        h("button", { type: "button", class: BTN_QUIET, onclick: () => go("documents") }, "Back to documents"),
      ],
    },
    h(
      "div",
      {
        class: state.queueHidden
          ? "grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(13rem,17rem)]"
          : "grid gap-3 lg:grid-cols-[minmax(13rem,17rem)_minmax(0,1fr)_minmax(13rem,17rem)]",
      },
      state.queueHidden ? null : h("div", { class: "grid content-start gap-2" }, h("div", { class: "flex items-center justify-between gap-2 px-1" }, h("span", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, `Documents · ${docs.length}`), iconBtn(ICON_PANEL_CLOSE, "Hide the document list")), queue),
      Panel(
        {
          title: selected.filename,
          lead: state.queueHidden ? iconBtn(ICON_PANEL_OPEN, "Show the document list") : null,
          description: [
            selected.pages?.length ? `page ${selected.pages.join(", ")}` : null,
            selected.documentDate ? `dated ${selected.documentDate}` : null,
            "every figure read from this document",
          ]
            .filter(Boolean)
            .join(" · "),
          actions: h(
            "div",
            { class: "flex items-center gap-1.5" },
            step(at - 1),
            h("span", { class: "px-1 font-mono text-[10.5px] text-[var(--sp-ink-4)]" }, `${at + 1}/${docs.length}`),
            step(at + 1),
            h(
              "button",
              {
                type: "button",
                class: "ml-1 rounded-[9px] border border-[var(--sp-line)] px-2.5 py-1.5 text-[11.5px] font-bold text-[var(--sp-ink-2)] hover:bg-[var(--sp-raise)]",
                onclick: () => viewDocument(c, selected.id.split("#")[0]),
              },
              "View original",
            ),
          ),
        },
        ...documentBody(c, selected),
      ),
      sidePane(c, selected),
    ),
    // Outside the card, lined up under the button of the same name at the top.
    h(
      "div",
      { class: "mt-4 flex justify-end" },
      h("button", { type: "button", class: BTN_QUIET, "data-key": "review:back-docs", onclick: () => go("documents") }, "Back to documents"),
    ),
  );
}

/** How well the document was read: the score, how many words, and the weakest page. Always shown. */
function extractionAccuracy(d) {
  const o = d.ocr;
  const tone = !o ? "neutral" : o.average >= 0.9 ? "good" : o.average >= 0.8 ? "warn" : "bad";
  return h(
    "div",
    { class: "mb-3 flex flex-wrap items-center gap-2" },
    h("span", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, "Extraction accuracy"),
    Chip([tone, o ? percent(o.average) : "Not available"]),
  );
}

function documentBody(c, d) {
  const mine = c.decisions[d.id];

  if (!d.extractedFields) {
    const file = c.files.find((f) => f.id === d.id.split("#")[0]);
    const supporting = d.decision === "not_relevant" && d.category === "power_of_attorney";
    const failed = d.decision === "error";
    const why = { encrypted: "password-protected", corrupt: "damaged file", too_large: "file too large", empty_file: "empty file", unsupported_type: "unsupported format" }[
      file?.result?.code
    ];
    return [
      h(
        "div",
        { class: "rounded-[13px] border border-dashed border-[var(--sp-line)] px-6 py-10 text-center" },
        h("p", { class: "text-[13.5px] font-bold" }, failed ? "Not processed" : supporting ? "Supporting document" : "Nothing extracted"),
        h(
          "p",
          { class: "mx-auto mt-1.5 max-w-[48ch] text-[12.5px] leading-relaxed text-[var(--sp-ink-3)]" },
          failed
            ? d.reasons[0] || "A service failed. Remove the file and upload it again."
            : supporting
              ? "This supports the household but carries no qualification figures of its own."
              : `No figures could be read from this document${why ? ` — ${why}` : ""}. If it was identified as the wrong type, change it on the right and it will be read again.`,
        ),
      ),
    ];
  }

  const figures = figuresOf(c, d.id);
  const types = state.status?.documentTypes || [];
  const feeds = types.find((t) => t.type === d.documentType)?.feeds || [];
  const covers = [...new Set(figures.map((f) => f.label))];
  if (!covers.length) covers.push(...feeds.map((k) => c.base.qualification.fields[k]?.label).filter(Boolean));

  return [
    h(
      "div",
      { class: "mb-3 flex flex-wrap items-center gap-2" },
      Chip(docMark(c, d)),
      ...d.checks.map((check) =>
        h(
          "span",
          {
            title: check.detail,
            class: check.ok
              ? "rounded-md bg-[var(--sp-good-soft)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold text-[var(--sp-good)]"
              : "rounded-md bg-[var(--sp-warn-soft)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold text-[var(--sp-warn)]",
          },
          `${check.ok ? "✓" : "!"} ${check.name}`,
        ),
      ),
    ),
    extractionAccuracy(d),
    d.summary ? h("p", { class: "mb-3 text-[12.5px] leading-relaxed text-[var(--sp-ink-2)]" }, d.summary) : null,
    covers.length
      ? h(
          "p",
          { class: "mb-3 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--sp-ink-3)]" },
          "Used for:",
          ...covers.map((label) => h("span", { class: "rounded-md bg-[var(--sp-raise)] px-1.5 py-[2px] text-[10.5px] font-semibold text-[var(--sp-ink-2)]" }, label)),
        )
      : null,
    figures.length
      ? h("div", { class: "grid gap-2" }, ...figures.map((f) => figureCard(c, d, f)))
      : h("p", { class: "text-[12.5px] text-[var(--sp-ink-3)]" }, "No qualification figures were read from this document."),
    ...d.warnings.map((w) => h("p", { class: "mt-2 text-[11.5px] leading-relaxed text-[var(--sp-warn)]" }, w)),
    // The sentence sits above the buttons rather than beside them. Squeezed
    // into the same row it wrapped to five words a line and read as a caption
    // on the button, which is not what it is: it is the thing being agreed to.
    h(
      "div",
      { class: "mt-4 grid gap-2.5 border-t border-[var(--sp-line)] pt-3.5" },
      h(
        "label",
        { class: "grid gap-1.5" },
        h("span", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, "Review note"),
        h("textarea", {
          rows: "3",
          class: INPUT_SM,
          placeholder: "Optional, for this document",
          "aria-label": "Review note for this document",
          "data-key": `note:${d.id}`,
          oninput: (e) => (c.notes[d.id] = e.target.value),
        }, c.notes[d.id] || ""),
      ),
      h(
        "p",
        { class: "text-[11.5px] leading-relaxed text-[var(--sp-ink-3)]" },
        mine
          ? "Press Edit to change the figures or the decision."
          : c.figDraft[d.id]
            ? "Your changes count once you confirm this document."
            : "Confirming records that you have read these figures against the document. Only then can they reach the record.",
      ),
      h(
        "div",
        { class: "flex flex-wrap items-center gap-2" },
        mine ? Chip(docMark(c, d)) : null,
        mine
          ? h("button", { type: "button", class: BTN_QUIET, "data-key": `edit:${d.id}`, onclick: () => reopen(c, d.id) }, "Edit")
          : h(
              "button",
              { type: "button", class: BTN_PRIMARY, "data-key": `verify:${d.id}`, onclick: () => decide(c, d.id, "approve") },
              d.decision === "accepted" ? "Verify" : "Verify anyway",
            ),
        mine ? null : h("button", { type: "button", class: BTN_QUIET, "data-key": `reject:${d.id}`, onclick: () => decide(c, d.id, "reject") }, "Reject"),
      ),
    ),
  ];
}

/** Why this document stopped for a person at all, and the two ways to answer. */
function sidePane(c, d) {
  const [fileId] = d.id.split("#");
  const entry = c.files.find((f) => f.id === fileId);
  const o = d.ocr;
  const reasons = d.decision === "accepted" ? [] : d.reasons || [];

  // content-start: the rows keep a fixed gap however tall the pane is stretched to match the middle.
  return h(
    "div",
    { class: "grid content-start gap-2.5" },
    h(
      "dl",
      { class: "grid content-start gap-y-3 rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3" },
      Fact("Type", d.category === "other" ? d.documentLabel || "Other document" : d.categoryLabel),
      Fact("Status", docMark(c, d)[1]),
      Fact("Added", formatDate(entry?.at)),
      Fact("Dated", d.documentDate || "Not stated"),
      Fact("Extraction accuracy", o ? percent(o.average) : "Not available"),
      d.confidence != null ? Fact("Type read at", percent(d.confidence)) : null,
    ),
    reasons.length || d.warnings.length
      ? h(
          "div",
          { class: "rounded-[13px] border border-[var(--sp-warn-line)] bg-[var(--sp-warn-soft)] px-3.5 py-3" },
          h("p", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-warn)] uppercase" }, "Why it stopped here"),
          h(
            "ul",
            { class: "mt-2 grid gap-1.5" },
            ...[...reasons, ...d.warnings].map((r) => h("li", { class: "text-[11.5px] leading-relaxed text-[var(--sp-ink-2)]" }, r)),
          ),
        )
      : null,
    entry?.result?.documents?.length && d.decision !== "error"
      ? h(
          "div",
          { class: "rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3.5 py-3" },
          h("p", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, "Type is wrong?"),
          h(
            "select",
            {
              class: `mt-2 ${INPUT_SM}`,
              "aria-label": "Document type",
              "data-key": `category:${d.id}`,
              disabled: Boolean(entry.rereading) || Boolean(c.decisions[d.id]),
              onchange: (e) => readAgain(c, d, e.target.value),
            },
            ...(state.status?.categories || []).map((cat) => h("option", { value: cat.key, selected: cat.key === d.category }, cat.label)),
          ),
          h(
            "p",
            { class: "mt-1.5 text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
            entry.rereading === d.id
              ? "Reading it again…"
              : d.categorySetByReviewer
                ? "Changed by you. It was read again as this type."
                : "Changing it reads the document again as that type, and takes back any decision on it.",
          ),
          entry.categoryError?.id === d.id ? h("div", { class: "mt-2" }, Alert("bad", entry.categoryError.message)) : null,
        )
      : null,
    h(
      "p",
      { class: "px-1 text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
      "Nothing read from a document counts on its own. A person confirms every figure, and that confirmation is what the financial record is allowed to use.",
    ),
  );
}

const Fact = (label, value) =>
  h(
    "div",
    { class: "min-w-0" },
    h("dt", { class: "font-mono text-[9.5px] font-semibold tracking-[0.12em] text-[var(--sp-ink-3)] uppercase" }, label),
    h("dd", { class: "mt-0.5 text-[12.5px] font-semibold break-words" }, value),
  );

function viewDocument(c, fileId) {
  const f = c.files.find((x) => x.id === fileId);
  if (!f) return;
  const ext = (f.name.split(".").pop() || "").toLowerCase();
  let body;
  if (["png", "jpg", "jpeg", "bmp", "gif", "webp"].includes(ext)) body = h("img", { src: f.url, alt: f.name });
  else if (ext === "pdf") body = h("iframe", { src: f.url, title: f.name });
  // sandbox="" for HTML: no scripts, no same-origin access.
  else if (ext === "html" || ext === "htm") body = h("iframe", { src: f.url, title: f.name, sandbox: "" });
  else body = h("p", { class: "p-8 text-center text-[12.5px] text-[var(--sp-ink-3)]" }, "This file type cannot be previewed in the browser.");
  $("#viewerName").textContent = f.name;
  $("#viewerOpen").href = f.url;
  $("#viewerBody").replaceChildren(body);
  $("#viewer").showModal();
}

/* ───────────────────────── the financial record ─────────────────────────
   Every figure the record holds, and the source behind each one. Source and
   confirmation are separate facts and shown separately: a figure read off a
   statement with high confidence is still unconfirmed until a person says so,
   and collapsing the two is exactly the shortcut that lets an extraction
   reach an outcome unchecked.
   ──────────────────────────────────────────────────────────────── */

/** What stops this record being verified, or null when nothing does. */
function canVerify(c) {
  if (c.verifiedAt) return null;
  if (!c.files.length) return "Upload a document first.";
  if (busy(c)) return "Wait until every file has been read.";
  if (waitingDocs(c).length) return "Confirm or reject the documents that passed first.";
  if (!anyApproved(c)) return "Confirm at least one document.";
  if (!usedCount(c)) return "Confirm at least one item first.";
  return null;
}

function recordLine(c, key) {
  const f = used(c, key) ? c.confirmed?.qualification.fields[key] : null;
  const value = !f || f.value === null || f.value === undefined ? null : f.value;
  const files = f ? [...new Set(f.sources.filter((s) => s.counted).map((s) => s.filename))] : [];
  const label = c.current.qualification.fields[key].label;
  const unit = MONEY_FIELDS.has(key) ? "Dollars" : key === "medicaidStatus" ? "Status" : "Months";

  return h(
    "li",
    { class: "grid gap-x-4 gap-y-1.5 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,13rem)] sm:items-baseline" },
    h(
      "div",
      { class: "min-w-0" },
      h("p", { class: "text-[12.5px] font-semibold break-words" }, label),
      value === null ? null : h("p", { class: "mt-0.5 text-[11px] text-[var(--sp-ink-3)]" }, unit),
    ),
    h(
      "p",
      { class: "font-mono text-[13px] font-bold tabular-nums sm:text-right" },
      value === null ? h("span", { class: "text-[var(--sp-ink-3)]", "aria-label": "Not confirmed" }, "—") : shown(key, value),
    ),
    value === null
      ? h("div")
      : h(
          "div",
          { class: "min-w-0 sm:text-right" },
          h("p", { class: "text-[11px] text-[var(--sp-ink-3)]" }, `${files.length === 1 ? "From a document" : `From ${files.length} documents`} · `, h("span", { class: "font-mono" }, files.join(", "))),
          h("p", { class: "mt-0.5 text-[11px] font-semibold text-[var(--sp-good)]" }, "Confirmed"),
          c.verifiedAt
            ? null
            : h(
                "button",
                { type: "button", class: "mt-0.5 text-[11px] text-[var(--sp-ink-4)] underline underline-offset-2 hover:text-[var(--sp-ink-2)]", onclick: () => setUsed(c, [key], false) },
                "Take it back out",
              ),
        ),
  );
}

function recordList(c) {
  return h(
    "section",
    { class: "overflow-hidden rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)]" },
    h("ul", { class: "divide-y divide-[var(--sp-line-soft)]" }, ...FIELD_ORDER.map((key) => recordLine(c, key))),
  );
}

function renderRecord(c) {
  if (!c.current) {
    return ProspectFrame(
      c,
      {
        step: "record",
        title: "Financial record",
        description: "Every figure this household's documents produced, and the source behind each one.",
      },
      Empty(
        "No figures yet",
        "Upload the household's documents and confirm what was read from each one. Their figures are then offered here, and nothing reaches this record until you accept it.",
      ),
    );
  }

  const offered = offeredFigures(c);
  const stopped = canVerify(c);
  const errors = c.current.overview.errors;

  return ProspectFrame(
    c,
    {
      step: "record",
      title: "Financial record",
      description: "Every figure this household's documents produced, and the source behind each one.",
      actions: c.verifiedAt
        ? h("button", { type: "button", class: BTN_QUIET, onclick: () => { c.verifiedAt = null; render(); } }, "Reopen the record")
        : h(
            "button",
            {
              type: "button",
              class: BTN_PRIMARY,
              "data-key": "record:save",
              disabled: Boolean(stopped),
              onclick: () => {
                c.verifiedAt = new Date().toISOString();
                render();
              },
            },
            "Save & continue",
          ),
    },
    c.verifiedAt
      ? h(
          "div",
          { class: "mb-4 rounded-[13px] border border-[var(--sp-good-soft)] bg-[var(--sp-good-soft)] px-4 py-3" },
          h("p", { class: "text-[12.5px] font-bold text-[var(--sp-good)]" }, "Verified"),
          h(
            "p",
            { class: "mt-1 text-[12px] leading-relaxed text-[var(--sp-ink-2)]" },
            `Confirmed ${formatDate(c.verifiedAt)}. These figures are ready for the financial assessment. Changing anything — a document, a decision, a figure — puts the record back to draft.`,
          ),
        )
      : stopped === null
        ? h(
            "div",
            { class: "mb-4 rounded-[13px] border border-[var(--sp-good-soft)] bg-[var(--sp-good-soft)] px-4 py-3" },
            h("p", { class: "text-[12.5px] font-bold text-[var(--sp-good)]" }, "Ready to save"),
            h(
              "p",
              { class: "mt-1 text-[12px] leading-relaxed text-[var(--sp-ink-2)]" },
              "Every document has been decided and the items you confirmed are in the table below. Anything you did not confirm is left out.",
            ),
          )
        : h(
            "div",
            { class: "mb-4 rounded-[13px] border border-[var(--sp-warn-line)] bg-[var(--sp-warn-soft)] px-4 py-3" },
            h("p", { class: "text-[12.5px] font-bold text-[var(--sp-warn)]" }, "This record is not finished yet"),
            h(
              "p",
              { class: "mt-1 text-[12px] leading-relaxed text-[var(--sp-ink-2)]" },
              stopped,
            ),
          ),
    confirmFigures(c),
    errors
      ? h(
          "div",
          { class: "mb-4" },
          Alert("warn", `${errors} file${errors === 1 ? "" : "s"} could not be processed. Remove and upload again if needed.`),
        )
      : null,
    recordList(c),
    // Figures from documents nobody has verified are not shown here at all; they appear once the document is verified.
    c.verifiedAt
      ? h("p", { class: "mt-4 text-right text-[12px] font-semibold text-[var(--sp-good)]" }, `Saved ${formatDate(c.verifiedAt)}.`)
      : stopped
        ? h("p", { class: "mt-4 text-right text-[11px] leading-relaxed text-[var(--sp-ink-3)]" }, stopped)
        : null,
    h(
      "p",
      { class: "mt-3 text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
      "This is where this application stops. The life plan, the approval ladder and the decision belong to the financial assessment tool this feeds.",
    ),
  );
}

/**
 * Ticking figures off against their evidence.
 *
 * Nothing is ticked by default. A list of pre-ticked figures with an Accept
 * button is a list nobody reads.
 */
/** The individual lines behind a feature, from documents the reviewer verified. */
function lineItems(c, key) {
  const f = c.current.qualification.fields[key];
  return f.sources
    .filter((s) => c.decisions[s.documentId] === "approve")
    .map((s) => {
      const doc = c.base.documents.find((d) => d.id === s.documentId);
      const gross = s.amount;
      const net = s.counted && s.net != null ? s.net : gross;
      const note = s.note || "";
      const colon = note.indexOf(": ");
      const split = colon > 0 && (note.indexOf("(") === -1 || colon < note.indexOf("("));
      const name = split ? note.slice(0, colon) : note;
      const why = split ? note.slice(colon + 2) : "";
      const parts = [];
      if (!s.counted) parts.push(whyNotCounted(c, doc, s));
      else if (net !== gross) parts.push("Statement " + shown(key, gross, true) + ", counted at " + shown(key, net, true) + " (" + why.replace(/^balance /, "reduced: balance ") + ")");
      else if (split && why) parts.push("Counted in full · " + why);
      else parts.push("Counted in full");
      if (s.edited && s.originalAmount != null) parts.push("edited by you, was " + shown(key, s.originalAmount, true));
      const shownKey = key === "monthsSinceLargestTransfer" ? "recentTransfers" : key;
      const id = key + "::" + s.documentId + "::" + s.ref;
      return { id, key, shownKey, kind: s.kind || "Item", name: name || s.kind || "Item", file: s.filename, counted: s.counted, confirmed: c.confirmedLines.has(id), value: s.counted ? net : gross, text: parts.join(" · ") };
    });
}

/**
 * The record's tick-off box: one tab per feature (Income, Assets, ...), a card for every
 * line from every verified document, and a Confirm button for that tab alone.
 */
function confirmFigures(c) {
  const keys = FIELD_ORDER.filter((k) => lineItems(c, k).length);
  if (!keys.length) return null;
  if (!keys.includes(c.recordTab)) c.recordTab = keys[0];
  const key = c.recordTab;
  const lines = lineItems(c, key);
  const locked = Boolean(c.verifiedAt); // a saved record cannot be edited until it is reopened
  const pending = lines.filter((l) => !l.confirmed);
  const picked = pending.filter((l) => c.tickLines.has(l.id));
  const addedCount = lines.filter((l) => l.confirmed).length;
  const field = c.current.qualification.fields[key];
  const mine = used(c, key) ? c.confirmed?.qualification.fields[key] : null;

  const confirmSelected = () => {
    for (const l of picked) {
      c.confirmedLines.add(l.id);
      c.tickLines.delete(l.id);
    }
    c.verifiedAt = null;
    evaluate(c);
  };

  const tab = (k) => {
    const all = lineItems(c, k);
    const on = k === key;
    const done = all.filter((l) => l.confirmed).length;
    return h(
      "button",
      {
        type: "button",
        role: "tab",
        "aria-selected": String(on),
        "data-key": "featuretab:" + k,
        class: on
          ? "grid max-w-[16rem] flex-none grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 rounded-t-[10px] border border-b-0 border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3 py-2 text-left shadow-[inset_0_2px_0_var(--sp-accent)]"
          : "grid max-w-[16rem] flex-none grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 rounded-t-[10px] border border-b-0 border-transparent px-3 py-2 text-left hover:bg-[var(--sp-canvas)]/60",
        onclick: () => {
          c.recordTab = k;
          render();
        },
      },
      h(
        "span",
        {
          class: done
            ? "row-span-2 grid h-[22px] w-[22px] place-items-center rounded-full bg-[var(--sp-good-soft)] text-[12px] font-extrabold text-[var(--sp-good)]"
            : "row-span-2 grid h-[22px] w-[22px] place-items-center rounded-full bg-[var(--sp-warn-soft)] text-[12px] font-extrabold text-[var(--sp-warn)]",
        },
        done ? "✓" : "•",
      ),
      h("span", { class: "truncate text-[12.5px] font-bold" }, c.current.qualification.fields[k].label),
      h("small", { class: "truncate text-[11px] text-[var(--sp-ink-3)]" }, done + " of " + all.length + " added to the record"),
    );
  };

  const card = (l) =>
    h(
      "label",
      {
        class: l.confirmed
          ? "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 rounded-[11px] border border-[var(--sp-good)] bg-[var(--sp-good-soft)] px-3 py-2.5"
          : l.counted
            ? "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3 py-2.5 hover:border-[var(--sp-ink-4)]"
            : "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 rounded-[11px] border border-dashed border-[var(--sp-line)] bg-[var(--sp-canvas)] px-3 py-2.5 hover:border-[var(--sp-ink-4)]",
      },
      h("input", {
        type: "checkbox",
        class: "mt-[1px] h-4 w-4 shrink-0 accent-[var(--sp-accent)]",
        checked: l.confirmed || c.tickLines.has(l.id),
        disabled: l.confirmed || locked,
        "data-key": "tick:" + l.id,
        onchange: (e) => {
          if (e.target.checked) c.tickLines.add(l.id);
          else c.tickLines.delete(l.id);
          render();
        },
      }),
      h(
        "span",
        { class: "min-w-0" },
        h(
          "span",
          { class: "flex flex-wrap items-center gap-1.5" },
          h("span", { class: "rounded-md bg-[var(--sp-accent-soft)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold tracking-[0.04em] text-[var(--sp-accent-ink)] uppercase" }, l.kind),
          l.confirmed ? h("span", { class: "rounded-md bg-[var(--sp-good-soft)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold text-[var(--sp-good)]" }, l.counted ? "Added to the record" : "Reviewed, not added") : null,
          !l.counted && !l.confirmed ? h("span", { class: "rounded-md bg-[var(--sp-raise)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold text-[var(--sp-ink-3)]" }, "Not counted") : null,
        ),
        h("span", { class: "mt-1 block text-[12.5px] font-semibold break-words" }, l.name),
        h("span", { class: "mt-0.5 block text-[11.5px] leading-relaxed break-words text-[var(--sp-ink-2)]" }, l.text),
        h("span", { class: "mt-0.5 block font-mono text-[10.5px] leading-snug break-words text-[var(--sp-ink-3)]" }, l.file),
        l.confirmed && !locked
          ? h(
              "button",
              {
                type: "button",
                class: "mt-1 text-[11px] text-[var(--sp-ink-3)] underline underline-offset-2 hover:text-[var(--sp-ink)]",
                onclick: (e) => {
                  e.preventDefault();
                  c.confirmedLines.delete(l.id);
                  c.verifiedAt = null;
                  evaluate(c);
                },
              },
              "Take it back out",
            )
          : null,
      ),
      h("span", { class: "pl-2 text-right font-mono text-[12.5px] font-semibold whitespace-nowrap tabular-nums" }, shown(l.shownKey, l.value, true)),
    );

  return h(
    "div",
    { class: "mb-4 overflow-hidden rounded-[13px] border border-[var(--sp-line)] bg-[var(--sp-canvas)]" },
    h("div", { role: "tablist", class: "flex gap-1.5 overflow-x-auto border-b border-[var(--sp-line)] bg-[var(--sp-raise)] px-2.5 pt-2.5" }, ...keys.map(tab)),
    h(
      "div",
      { role: "tabpanel", class: "grid gap-3 p-4" },
      h(
        "div",
        { class: "flex flex-wrap items-center justify-between gap-2" },
        h(
          "div",
          {},
          h("h4", { class: "text-[14px] font-extrabold tracking-[-0.01em]" }, field.label),
          h(
            "p",
            { class: "text-[11.5px] text-[var(--sp-ink-3)]" },
            (c.verifiedAt ? "The record is saved. Reopen it to change anything. " : "Select the items to use, then press the button. ") + addedCount + " of " + lines.length + " added" + (mine && mine.value !== null && mine.value !== undefined ? " · in the record: " + shown(key, mine.value, true) : ""),
          ),
        ),
        pending.length && !locked
          ? h(
              "button",
              {
                type: "button",
                class: "text-[11.5px] font-bold text-[var(--sp-accent-ink)] hover:underline",
                onclick: () => {
                  const all = pending.every((l) => c.tickLines.has(l.id));
                  for (const l of pending) (all ? c.tickLines.delete(l.id) : c.tickLines.add(l.id));
                  render();
                },
              },
              pending.every((l) => c.tickLines.has(l.id)) ? "Clear" : "Select all",
            )
          : null,
      ),
      h("div", { class: "grid gap-2 sm:grid-cols-2" }, ...lines.map(card)),
      h(
        "div",
        { class: "flex flex-wrap items-center gap-2 border-t border-[var(--sp-line-soft)] pt-3" },
        h(
          "button",
          { type: "button", class: BTN_PRIMARY, "data-key": "record:confirm-tab", disabled: picked.length === 0 || locked, onclick: confirmSelected },
          picked.length ? "Use the selected items (" + picked.length + ")" : "Use the selected items",
        ),
        pending.length === 0 && !locked ? h("span", { class: "text-[11.5px] text-[var(--sp-good)] font-semibold" }, "Everything here has been added.") : null,
      ),
    ),
  );
}

/**
 * Figures the documents mention that cannot be accepted yet.
 *
 * Not hidden: it is information about the household, and a reviewer who
 * cannot see it will not go looking. But it has no checkbox, and it carries
 * the reason in plain words.
 */
function proposedFigures(c, blocked) {
  return h(
    "section",
    { class: "grid gap-3 rounded-[11px] border border-[var(--sp-line)] bg-[var(--sp-canvas)] p-3.5" },
    h(
      "header",
      { class: "grid gap-1" },
      h("h3", { class: "text-[12.5px] font-extrabold" }, "Mentioned, but not offered for the record"),
      h(
        "p",
        { class: "max-w-[80ch] text-[11px] leading-relaxed text-[var(--sp-ink-3)]" },
        "Figures the documents carry that cannot be brought in as things stand. Each says why.",
      ),
    ),
    h(
      "ul",
      { class: "grid gap-2" },
      ...blocked.map((i) =>
        h(
          "li",
          { class: "grid gap-0.5" },
          h(
            "div",
            { class: "flex flex-wrap items-center gap-2.5" },
            h("span", { class: "min-w-0 flex-1 text-[12.5px] font-semibold text-[var(--sp-ink-2)]" }, i.label),
            h("span", { class: "truncate font-mono text-[10.5px] text-[var(--sp-ink-4)]" }, i.files.join(", ") || "no document"),
            h("span", { class: "font-mono text-[12.5px] tabular-nums text-[var(--sp-ink-2)]" }, shown(i.key, i.value, true)),
          ),
          h("p", { class: "max-w-[80ch] text-[11px] leading-relaxed text-[var(--sp-ink-3)]" }, i.why),
        ),
      ),
    ),
  );
}

/* ───────────────────────── the shell ───────────────────────── */

function renderRail() {
  const c = hh();
  const toReview = state.households.reduce((a, x) => a + waitingDocs(x).length, 0);

  const item = (view, label, count, enabled) =>
    h(
      "button",
      {
        type: "button",
        "aria-current": state.view === view ? "page" : null,
        disabled: !enabled,
        class:
          state.view === view
            ? "nav-item flex w-full items-center gap-2 rounded-[9px] px-3 text-left text-[13px] transition-colors duration-150 bg-[var(--sp-accent-soft)] font-bold text-[var(--sp-accent-ink)]"
            : enabled
              ? "nav-item flex w-full items-center gap-2 rounded-[9px] px-3 text-left text-[13px] transition-colors duration-150 font-semibold text-[var(--sp-ink-2)] hover:bg-[var(--sp-raise)] hover:text-[var(--sp-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]"
              : "nav-item flex w-full items-center gap-2 rounded-[9px] px-3 text-left text-[13px] font-semibold text-[var(--sp-ink-4)]",
        onclick: () => {
          if (view === "review" && c) c.reviewScreen = "list"; // the list of every resident comes first
          go(view);
        },
      },
      h("span", { class: "truncate" }, label),
      count
        ? h("span", { class: "ml-auto rounded-full bg-[var(--sp-accent)] px-1.5 py-[2px] font-mono text-[9.5px] font-semibold text-[var(--sp-on-accent)]" }, count)
        : null,
    );

  $("#rail").replaceChildren(
    h(
      "div",
      { class: "shrink-0 px-4 py-[18px]" },
      h(
        "button",
        { type: "button", class: "inline-flex rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]", onclick: () => go("overview") },
        h(
          "span",
          { class: "inline-flex select-none items-baseline font-extrabold tracking-[-0.03em] text-[22px]" },
          h("span", { class: "text-[var(--sp-ink)]" }, "fin"),
          h("span", { class: "text-[var(--sp-accent-ink)]" }, "Q"),
        ),
      ),
    ),
    h(
      "div",
      { class: "nav-list min-h-0 flex-1 px-2.5 py-3.5" },
      h(
        "div",
        { class: "nav-group" },
        h("p", { class: "nav-group-label px-2.5 font-mono text-[9.5px] font-semibold tracking-[0.16em] text-[var(--sp-accent-ink)] uppercase opacity-70" }, "Work"),
        item("overview", "Overview", 0, true),
        item("review", "Document review", toReview, state.households.some((x) => x.files.length)),
      ),
    ),
    h(
      "div",
      { class: "shrink-0 border-t border-[var(--sp-line-soft)] px-4 py-3.5" },
      h("p", { class: "pb-1.5 font-mono text-[9px] font-semibold tracking-[0.15em] text-[var(--sp-ink-4)] uppercase" }, "Community"),
      h("p", { class: "truncate rounded-lg border border-[var(--sp-line)] bg-[var(--sp-canvas)] px-2.5 py-2 text-[12px] font-bold text-[var(--sp-ink)]" }, "Rogue Valley Manor"),
    ),
  );
}

function renderTopBar() {
  const ready = state.status?.ready;
  const servicesOk = ready?.azure && ready?.openai;

  $("#topbar").replaceChildren(
    h("p", { class: "truncate font-mono text-[10.5px] font-semibold tracking-[0.14em] text-[var(--sp-ink-4)] uppercase" }, "Pacific Retirement Services"),
    h("span", { "aria-hidden": "true", class: "text-[var(--sp-ink-4)]" }, "/"),
    h("p", { class: "truncate text-[12.5px] font-bold text-[var(--sp-ink-2)]" }, "Rogue Valley Manor"),
    h(
      "div",
      { class: "ml-auto flex items-center gap-2" },
      // This application stands on two services it does not own. When either
      // is missing, every upload fails in a way that looks like a bug, so it
      // says so here rather than letting people find out one file at a time.
      state.status
        ? Chip(servicesOk ? ["good", "Services connected"] : ["bad", ready?.azure ? "OpenAI key missing" : "Azure keys missing"])
        : Chip(["neutral", "Connecting"]),
      userMenu(),
    ),
  );
}

function userMenu() {
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  return h(
    "div",
    { class: "relative" },
    h(
      "button",
      {
        type: "button",
        "aria-expanded": String(state.menu),
        "aria-haspopup": "menu",
        class: state.menu
          ? "flex items-center gap-2.5 rounded-lg border border-[var(--sp-line)] bg-[var(--sp-raise)] py-1 pr-2 pl-1 transition-colors duration-150"
          : "flex items-center gap-2.5 rounded-lg border border-transparent py-1 pr-2 pl-1 transition-colors duration-150 hover:border-[var(--sp-line)] hover:bg-[var(--sp-raise)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]",
        onclick: (e) => {
          e.stopPropagation();
          state.menu = !state.menu;
          render();
        },
      },
      h("span", { "aria-hidden": "true", class: "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--sp-accent)] text-[11px] font-extrabold text-[var(--sp-on-accent)]" }, "RV"),
      h(
        "span",
        { class: "hidden text-left sm:block" },
        h("span", { class: "block text-[12px] leading-tight font-bold text-[var(--sp-ink)]" }, "Reviewer"),
        h("span", { class: "block text-[10.5px] leading-tight text-[var(--sp-ink-4)]" }, "Sales financial reviewer"),
      ),
    ),
    state.menu
      ? h(
          "div",
          {
            role: "menu",
            class: "absolute top-[calc(100%+6px)] right-0 z-30 w-60 rounded-xl border border-[var(--sp-line)] bg-[var(--sp-canvas)] p-1.5 shadow-lg shadow-black/5",
            onclick: (e) => e.stopPropagation(),
          },
          h(
            "div",
            { class: "border-b border-[var(--sp-line-soft)] px-2.5 pt-1.5 pb-2.5" },
            h("p", { class: "text-[12.5px] font-bold" }, "Reviewer"),
            h("p", { class: "mt-1.5 text-[11px] text-[var(--sp-ink-3)]" }, "Sales financial reviewer at Rogue Valley Manor"),
          ),
          h(
            "div",
            { class: "flex items-center justify-between px-2.5 py-2" },
            h("span", { class: "text-[12px] font-semibold text-[var(--sp-ink-2)]" }, "Appearance"),
            themeToggle(),
          ),
          state.login?.loginRequired
            ? h(
                "button",
                {
                  type: "button",
                  role: "menuitem",
                  class: "mt-1 block w-full border-t border-[var(--sp-line-soft)] px-2.5 pt-2.5 pb-2 text-left text-[12px] font-semibold text-[var(--sp-ink-2)] hover:text-[var(--sp-ink)]",
                  onclick: signOut,
                },
                "Sign out",
              )
            : null,
        )
      : null,
  );
}

const SUN =
  '<svg viewBox="0 0 24 24" class="h-[17px] w-[17px]" aria-hidden="true" fill="none"><circle cx="12" cy="12" r="4.2" stroke="currentColor" stroke-width="1.6"/><g stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2"/><path d="M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4L17 7M7 17l-1.6 1.6"/></g></svg>';
const MOON =
  '<svg viewBox="0 0 24 24" class="h-[17px] w-[17px]" aria-hidden="true" fill="none"><path d="M20 13.4A8.2 8.2 0 1 1 10.6 4a6.6 6.6 0 0 0 9.4 9.4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';

/**
 * Light/dark. With nothing stored the page follows the operating system,
 * which the token file handles; pressing this writes an explicit choice.
 */
function currentlyDark() {
  const explicit = document.documentElement.getAttribute("data-theme");
  if (explicit === "dark" || explicit === "light") return explicit === "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function toggleTheme() {
  const next = !currentlyDark();
  document.documentElement.setAttribute("data-theme", next ? "dark" : "light");
  try {
    localStorage.setItem("app-theme", next ? "dark" : "light");
  } catch {
    // Private windows and blocked site data: the switch still works for this
    // page view, it just will not be remembered.
  }
  paintThemeToggles();
  render();
}

function themeToggle() {
  const dark = currentlyDark();
  const btn = h("button", {
    type: "button",
    "data-theme-toggle": true,
    "aria-label": dark ? "Switch to light" : "Switch to dark",
    title: dark ? "Switch to light" : "Switch to dark",
    class:
      "inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--sp-line)] bg-[var(--sp-canvas)] text-[var(--sp-ink-3)] transition-colors duration-150 hover:bg-[var(--sp-raise)] hover:text-[var(--sp-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-accent)]",
    onclick: toggleTheme,
  });
  btn.innerHTML = dark ? SUN : MOON;
  return btn;
}

function paintThemeToggles() {
  const dark = currentlyDark();
  for (const btn of document.querySelectorAll("[data-theme-toggle]")) {
    btn.innerHTML = dark ? SUN : MOON;
    btn.setAttribute("aria-label", dark ? "Switch to light" : "Switch to dark");
    btn.setAttribute("title", dark ? "Switch to light" : "Switch to dark");
  }
}

/* ───────────────────────── render ───────────────────────── */

function screenFor() {
  const c = hh();
  if (state.view === "overview") return renderOverview();
  if (state.view === "new") return renderNew();
  if (state.view === "review" && (!c || c.reviewScreen !== "detail")) return reviewHome();
  if (!c) return renderOverview();
  if (state.view === "household") return renderHousehold(c);
  if (state.view === "documents") return renderDocuments(c);
  if (state.view === "review") return renderReview(c);
  if (state.view === "record") return renderRecord(c);
  return renderOverview();
}

function render() {
  // Rebuilding the tree loses the caret and the scroll position, which is
  // intolerable while somebody is correcting a figure. Both are put back.
  const key = document.activeElement?.getAttribute?.("data-key");
  const y = $("#scroll")?.scrollTop ?? 0;

  renderRail();
  renderTopBar();
  $("#scroll").replaceChildren(screenFor());

  if ($("#scroll")) $("#scroll").scrollTop = y;
  if (key) document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

/* ───────────────────────── sign in ───────────────────────── */

function showSignIn(message) {
  $("#signin").hidden = false;
  $("#app").hidden = true;
  const p = $("#signinProblem");
  p.hidden = !message;
  p.textContent = message || "";
  $("#signinUser").focus();
}

function showApp() {
  $("#signin").hidden = true;
  $("#app").hidden = false;
}

async function signIn(e) {
  e.preventDefault();
  const p = $("#signinProblem");
  p.hidden = true;
  $("#signinGo").disabled = true;
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: $("#signinUser").value, password: $("#signinPass").value }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || "Could not sign in.");
    $("#signinPass").value = "";
    state.login = { loginRequired: true, signedIn: true };
    showApp();
    if (!state.status) await loadStatus();
    render();
  } catch (err) {
    p.textContent = err.message;
    p.hidden = false;
  }
  $("#signinGo").disabled = false;
}

async function signOut() {
  await fetch("/api/logout", { method: "POST" }).catch(() => {});
  window.removeEventListener("beforeunload", warnLeaving);
  location.reload();
}

async function loadStatus() {
  try {
    state.status = await (await fetch("/api/status")).json();
  } catch {
    state.status = null;
  }
}

/* ───────────────────────── boot ───────────────────────── */

const warnLeaving = (e) => state.households.some((c) => c.files.length) && e.preventDefault();

async function boot() {
  paintThemeToggles();
  $("#signinForm").addEventListener("submit", signIn);
  $("#viewerClose").addEventListener("click", () => $("#viewer").close());
  $("#viewer").addEventListener("close", () => $("#viewerBody").replaceChildren());
  // A file dropped beside the panel must not navigate away and lose the case.
  for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
  document.addEventListener("click", () => {
    if (!state.menu) return;
    state.menu = false;
    render();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !state.menu) return;
    state.menu = false;
    render();
  });
  window.addEventListener("beforeunload", warnLeaving);
  document.querySelector("#signin [data-theme-toggle]")?.addEventListener("click", toggleTheme);

  const session = await fetch("/api/session")
    .then((r) => r.json())
    .catch(() => ({ loginRequired: false, signedIn: true }));
  state.login = session;

  if (session.loginRequired && !session.signedIn) {
    return showSignIn(
      session.configured ? "" : "Sign-in is not set up yet. Ask the administrator to set the username and password.",
    );
  }

  showApp();
  await loadStatus();
  render();
}

boot();

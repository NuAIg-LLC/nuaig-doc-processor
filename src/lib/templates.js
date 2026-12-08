"use strict";

/**
 * Template registry.
 *
 * A template is a plain JSON description of the fields to extract for one
 * document type. They live in server/templates/*.json, so adding a new type
 * is a file drop, not a code change. The registry:
 *   - resolves `extends` and "$name" references,
 *   - compiles each template to a strict JSON Schema (every key required,
 *     every value nullable, no extra keys),
 *   - appends the shared tail every template gets (additional_fields,
 *     conflicts, extraction_notes), which is how the model can add fields
 *     the template did not anticipate without inventing keys.
 *
 * Field shorthand:
 *   "string" | "number" | "integer" | "boolean" | "money" | "date"
 *   "money: description"            type with a description
 *   "enum(a|b|c): description"      closed set
 *   ["spec"]                        array of spec
 *   { "k": "spec", ... }            object
 *   "$name"                         reference to a definition
 */

const fs = require("fs");
const path = require("path");
const config = require("./config");

const TYPES = new Set(["string", "number", "integer", "boolean", "money", "date"]);

let registry = null;

function load() {
  const defs = {};
  const raw = [];
  const files = fs.readdirSync(config.templatesDir).filter((f) => f.endsWith(".json")).sort();
  for (const f of files) {
    const body = JSON.parse(fs.readFileSync(path.join(config.templatesDir, f), "utf8"));
    Object.assign(defs, body.definitions || {});
    for (const t of body.templates || []) raw.push({ ...t, file: f });
  }

  const byType = new Map();
  for (const t of raw) {
    if (!t.type || !t.label) throw new Error(`Template in ${t.file} needs "type" and "label".`);
    if (byType.has(t.type)) throw new Error(`Duplicate template type "${t.type}" (${t.file}).`);
    byType.set(t.type, t);
  }

  const templates = new Map();
  for (const t of raw) {
    const fields = { ...(t.extends ? resolveDef(defs, t.extends) : {}), ...(t.fields || {}) };
    templates.set(t.type, {
      type: t.type,
      label: t.label,
      group: t.group || "general",
      description: t.description || "",
      hints: t.hints || "",
      rules: t.rules || [],
      fallback: Boolean(t.fallback),
      expectsMoney: t.expects_money !== false,
      feeds: t.feeds || [], // qualification fields this type can supply; none = not relevant
      schema: compileObject({ ...fields, ...TAIL }, defs, t.type),
    });
  }

  if (![...templates.values()].some((t) => t.fallback)) {
    throw new Error('One template must be marked "fallback": true (the default template).');
  }
  registry = templates;
}

const TAIL = {
  evidence_meta: {
    issuer: "string: the institution or person who produced the document",
    issue_date: "string: the date the document was issued, as YYYY-MM-DD",
    period_start: "string: start of the period covered, as YYYY-MM-DD, null if none",
    period_end: "string: end of the period covered, as YYYY-MM-DD, null if none",
  },
  additional_fields: [
    {
      key: "string: snake_case name for a labelled value that is on the document but has no field above",
      value: "string: the value exactly as printed",
      source_text: "string: the words around it on the page",
    },
  ],
  conflicts: ["string: any place where the document disagrees with itself (e.g. a summary that differs from its own detail). Describe both figures."],
  extraction_notes: "string: anything a reviewer should know that does not fit a field (ambiguities, illegible parts, pages missing). null if nothing.",
};

function resolveDef(defs, name) {
  const d = defs[name];
  if (!d) throw new Error(`Unknown definition "${name}".`);
  return d;
}

/* ------------------------------ compiler ------------------------------ */

function parseLeaf(spec) {
  let m = /^enum\(([^)]*)\)\s*(?::\s*([\s\S]*))?$/.exec(spec);
  if (m) {
    const values = m[1].split("|").map((s) => s.trim()).filter(Boolean);
    return { type: ["string", "null"], enum: [...values, null], ...(m[2] ? { description: m[2].trim() } : {}) };
  }
  const idx = spec.indexOf(":");
  const kind = (idx === -1 ? spec : spec.slice(0, idx)).trim();
  const description = idx === -1 ? "" : spec.slice(idx + 1).trim();
  if (!TYPES.has(kind)) throw new Error(`Unknown field type "${kind}" in "${spec}".`);
  const base = { money: "number", date: "string" }[kind] || kind;
  const extra =
    kind === "money" ? "Plain number in the document's currency, no symbols or commas. Negative if the document shows it as negative." :
    kind === "date" ? "Exactly as printed on the document." : "";
  const desc = [description, extra].filter(Boolean).join(" ");
  return { type: [base, "null"], ...(desc ? { description: desc } : {}) };
}

function compile(spec, defs, where) {
  if (typeof spec === "string") {
    if (spec.startsWith("$")) {
      const def = resolveDef(defs, spec.slice(1));
      return compileObject(def, defs, where);
    }
    return parseLeaf(spec);
  }
  if (Array.isArray(spec)) {
    if (spec.length !== 1) throw new Error(`Array spec needs exactly one item type (${where}).`);
    return { type: "array", items: compile(spec[0], defs, where) };
  }
  if (spec && typeof spec === "object") return compileObject(spec, defs, where);
  throw new Error(`Bad field spec in ${where}.`);
}

function compileObject(fields, defs, where) {
  const properties = {};
  for (const [k, v] of Object.entries(fields)) properties[k] = compile(v, defs, `${where}.${k}`);
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

/* -------------------------------- API --------------------------------- */

function all() {
  if (!registry) load();
  return [...registry.values()];
}

function get(type) {
  if (!registry) load();
  return registry.get(type) || null;
}

function fallback() {
  return all().find((t) => t.fallback);
}

/** Types the classifier may choose from (everything except the fallback). */
function classifiable() {
  return all().filter((t) => !t.fallback);
}

function reload() {
  registry = null;
  load();
}

module.exports = { all, get, fallback, classifiable, reload };

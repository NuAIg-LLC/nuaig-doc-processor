# Nuaig Doc Processor v2

Azure OCR → classification gate → template-driven extraction → validation.
Runs on **http://localhost:5000**.

## Run

```
copy .env.example .env      # then fill in the keys
npm install
npm start                   # or: npm run dev
npm test                    # 37 tests, no network or keys needed
```

## Pipeline

```
upload → file checks → Azure OCR → GATE → template extraction → validation → JSON
                                    │
                                    ├ financial, known type   → that type's template
                                    ├ financial, unknown type → default template (+ additional_fields)
                                    └ non-financial / low confidence / unreadable
                                           → NOTHING extracted: accounts, liabilities,
                                             income_streams, expenses, transfers all []
```

| Stage | File | What it does |
|---|---|---|
| File checks | `server/lib/filecheck.js` | size, real type by magic bytes, encrypted / corrupt PDF, `.txt`, renamed files |
| OCR | `server/lib/azure.js` | Azure Document Intelligence `prebuilt-layout`, markdown output, per-page text |
| Gate | `server/lib/classify.js` | model picks a type from the template registry, says if it is financial, how sure; a deterministic money-signal check backs it up. Splits bundles by page |
| Extraction | `server/lib/extract.js` | strict JSON schema from the chosen template; nulls, never zeros |
| Validation | `server/lib/validate.js` | every amount must appear in the OCR text; ZIP/room numbers flagged; totals and running balances re-added; SSNs redacted |

## Statuses

`ok` · `not_financial` · `needs_review` (low confidence, or "financial" with no money in the text) · `unreadable` · `rejected` (refused before OCR) · `error`.

Confidence threshold: `GATE_MIN_CONFIDENCE` (default 0.7).

## Adding or changing a document type

Templates are plain JSON in `server/templates/`. Drop in a file (or add an entry) — no code change. The gate's prompt and the extraction schema are both generated from them.

```json
{ "type": "lease_summary", "label": "Lease summary", "description": "…", "hints": "…",
  "fields": { "monthly_rent": "money: base rent", "tenant": "string" },
  "rules": ["Deposits are not rent."] }
```

Field shorthand: `string | number | integer | boolean | money | date`, `"money: description"`,
`enum(a|b|c)`, `["…"]` for arrays, `{…}` for objects, `"$name"` for a shared definition,
`"extends": "ledger_core"` to inherit the financial buckets. Set `"expects_money": false`
for types that legitimately have no amounts (W-9, bill of lading).

Every template automatically gets `additional_fields`, `conflicts` and `extraction_notes`, which is
how the model can report something the template did not anticipate without inventing keys.
One template must have `"fallback": true` (`unknown_financial`).

## Privacy

Documents are held in memory for the request and never written to disk. Identity numbers are
reported as types only.

# Nuaig Doc Processor v4

One page, top to bottom: **upload → review each document → qualification fields → approve or reject**.
Needs Node.js 24, an Azure Document Intelligence resource and an OpenAI API key.
Runs on **http://localhost:5003**.

```
npm install
copy .env.example .env    # then add your keys
npm start
npm test                  # no network or keys needed
```

## Deploying on Vercel

`vercel.json` and `api/index.js` are all it needs. In the Vercel project set `AZURE_DI_ENDPOINT`,
`AZURE_DI_KEY` and `OPENAI_API_KEY` under Environment Variables, and leave Root Directory empty.

- Files are limited to **4 MB** each there (Vercel refuses larger requests).
- The app has **no login**: turn on Vercel Deployment Protection, or anyone with the link can
  upload files and spend your Azure and OpenAI credit.

## Approval rules

- A document that **passed** validation is included in the proposed figures; **Reject** removes it.
- A document that **needs attention or failed** counts only if you **Approve anyway**.
- Documents with nothing extracted cannot be approved.
- The final **Approve** unlocks once every **passed** document is approved or rejected and at
  least one document is approved. **Approve all that passed** does this in one click.
- Unconfirmed fields are left blank in the result.
- **Rules and settings** are shown with the final decision. Defaults: today, gross income, 90-day
  statements, 60-month look-back. **Re-analyze** applies changes without reading files again.

## Correcting figures

The values under **Figures** can be edited. Totals recalculate at once, the value the AI read is kept
and shown with **Undo**, and the downloaded result records the change. Editing does not make a
document count: it still has to pass or be approved. Re-analyzing a document discards its edits.

## Categories

The AI gives each document one of 13 categories (`src/lib/categories.js`). If that disagrees with
the detailed type it identified, the document needs attention. If a reviewer changes it, that
document is read again (Azure and OpenAI calls) with the new category and must be decided again.
Each reviewed document shows its own age rule. A reviewer can set a different limit in days and
choose **Re-analyze with AI**; the AI reads that document again and the app applies the limit.
Leave the box empty to return to the standard rule.

Power of attorney is a supporting document: it supplies no figures. Trust assets need approval.

- Any later change (file, decision, entry) withdraws the final decision.
- "Download result" gives the JSON, with `assessmentDecision`. Nothing is sent to another system.

## Limits

Up to **10 files** per case (`MAX_FILES`). A PDF holding several documents counts as one file.

Decisions live in the browser tab only: no database, no login, no audit trail, and no record of
who approved. Reloading clears everything. All files are treated as one applicant's.

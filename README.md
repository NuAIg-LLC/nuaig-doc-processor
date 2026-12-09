# Nuaig Doc Processor v4

Three pages: **1 Upload → 2 Review documents → 3 Qualification fields and the final decision**.
Use the buttons or the steps bar to move between pages, and the ← → arrows to move between documents.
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
- **Login:** set `APP_USERNAME` and `APP_PASSWORD` in the Vercel project settings (Environment Variables)
  and redeploy. On Vercel, until both are set nobody can sign in, so the app stays locked. The login is one
  shared account and a signed cookie (12 hours); `SESSION_SECRET` is optional. Locally, put the same two
  lines in `.env`. Never commit the password.

## Approval rules

- A document that **passed** validation is included in the proposed figures until you **Reject** it.
- A document that **needs attention or failed** counts only if you **Verify anyway**.
- After **Verify** or **Reject** the document is locked. **Edit** unlocks it so it can be changed and
  verified or rejected again.
- Each document has its own **Review note**.
- The upload list shows **Needs review**, **Verified** or **Rejected** for each file.
- Documents with nothing extracted cannot be verified.
- The final **Approve** unlocks once every **passed** document is verified or rejected and at
  least one document is verified. **Verify all that passed** does this in one click.
- Unconfirmed fields are left blank in the result.
- The age rule and **Rules and settings** panels are hidden for now (`SHOW_RULES` in `public/app.js`).
  Defaults: today, gross income, 90-day statements, 60-month look-back.

## Correcting figures

The values under **Figures** can be edited. A changed value is held until the document is verified; only then do the totals
change. The value the AI read is kept and shown with **Undo**. Editing does not make a
document count: it still has to pass or be verified. Re-analyzing a document discards its edits.

## Categories

The AI gives each document one of 13 categories (`src/lib/categories.js`). If that disagrees with
the detailed type it identified, the document needs attention. If a reviewer changes it, that
document is read again (Azure and OpenAI calls) with the new category and must be decided again.
Each reviewed document shows its own age rule. A reviewer can set a different limit in days and
choose **Re-analyze with AI**; the AI reads that document again and the app applies the limit.
Leave the box empty to return to the standard rule.

Power of attorney is a supporting document: it supplies no figures. Trust assets need approval.

- Any later change (file, decision, entry) withdraws the final decision.
- The decision is shown on screen only. It is not saved or sent to another system.

## Limits

Up to **10 files** per case (`MAX_FILES`). A PDF holding several documents counts as one file.

Decisions live in the browser tab only: no database, no login, no audit trail, and no record of
who approved. Reloading clears everything. All files are treated as one applicant's.

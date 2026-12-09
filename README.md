# finQ Doc Processor

The first few steps of the finQ financial assessment, as a standalone app that reads documents:
**Overview → Start an application → Documents → Document review → Financial record**, and it stops
there. The life plan, the approval ladder and the decision belong to the assessment tool this feeds.

It wears the parent app's shell on purpose. The nav rail, top bar, journey rail, panels, tables and
tokens are the parent's, built from the same `--sp-*` custom properties, so these screens lift into
`nuaig-financial-assessment-tool` without being redesigned.

Nothing is stored. No database, no files on disk: a household lives in the browser tab and leaves
with it. Documents are read in memory and never written down.

Needs Node.js 24, an Azure Document Intelligence resource and an OpenAI API key.
Runs on **http://localhost:5003**.

```
npm install
copy .env.example .env    # then add your keys
npm run build:css         # regenerate public/styles.css after any UI change
npm start
npm test                  # no network or keys needed
```

## The stylesheet

`public/styles.css` is generated, and committed, so the app needs no build step to deploy. The
source is `styles/app.css`: Tailwind v4 plus the parent's design tokens copied verbatim from
`packages/ui/src/tokens.css`. Scanning is pinned to `public/index.html` and `public/app.js`
(`source(none)`) so Tailwind never walks the templates or sample documents.

Rebuild it after editing markup or classes:

```
npm run build:css         # once
npm run watch:css         # while working
```

Class names in `public/app.js` are written as complete literals, never assembled with `${}`, or the
scanner cannot see them and the rule is dropped.

## Screens

| Screen | What it is for |
| --- | --- |
| **Overview** | What is waiting on a person, the pipeline's shape, and recently added households. |
| **Start an application** | The parent's new-prospect form: name, care level, state, date of birth, SSN. |
| **Household** | The resident's details and what has been brought into the record so far. |
| **Documents** | Upload, read, and watch each file through check → OCR → classify → extract → validate. |
| **Document review** | One document at a time: what was read, the checks it passed, and the figures it proposes. |
| **Financial record** | Every figure, the document behind it, and the final **Verify these figures**. |

## Deploying on Vercel

`vercel.json` and `api/index.js` are all it needs. In the Vercel project set `AZURE_DI_ENDPOINT`,
`AZURE_DI_KEY` and `OPENAI_API_KEY` under Environment Variables, and leave Root Directory empty.

- Files are limited to **4 MB** each there (Vercel refuses larger requests).
- **Login:** set `APP_USERNAME` and `APP_PASSWORD` in the Vercel project settings (Environment Variables)
  and redeploy. On Vercel, until both are set nobody can sign in, so the app stays locked. The login is one
  shared account and a signed cookie (12 hours); `SESSION_SECRET` is optional. Locally, put the same two
  lines in `.env`. Never commit the password.

## Confirming documents

Nothing a document says counts on its own. Extraction proposes; a person confirms.

- A document that **passed** every check still waits for **Confirm this document**.
- A document that **needs attention or failed** can be taken with **Confirm it anyway**.
- **Reject it** leaves the document on the file and its figures out of the record.
- A decided document is locked. **Edit** unlocks it to be changed and decided again.
- Each document carries its own **Review note**.
- The documents table reads **Needs review**, **Confirmed** or **Rejected** per file.
- A document with nothing read from it cannot be confirmed.
- **Confirm all that passed** decides every clean document in one click.
- Changing a document's kind reads it again (Azure and OpenAI calls) and takes back its decision.

## Confirming figures

A confirmed document offers its figures to the record; it does not put them there. On the financial
record each offered figure is ticked off against the document it came from, a few at a time with
**Confirm the ticked** or in one go with **Confirm all**. A figure resting on a document nobody has
decided on is shown under *Mentioned,
but not offered for the record*, with the reason.

A section's total counts only the figures actually brought in, and reads **so far** until the
section is whole, so a partial total is never mistaken for an agreed one.

**Verify these figures** is the last act, and unlocks only when every document has been decided, at
least one was confirmed, no figure is still waiting, and something has been brought in. Figures
nobody established are handed over **blank, never as zero** — that is a warning, not a blocker.

- The age rule and **Rules and settings** panels are hidden for now (`SHOW_RULES` in `public/app.js`).
  Defaults: today, gross income, 90-day statements, 60-month look-back.

## Correcting figures

Every figure on a document is editable in the review. A changed value is held until that document
is confirmed; only then does it reach the record. What the AI read is kept and shown with **Undo**.
Editing does not make a document count: it still has to be confirmed. Reading a document again
discards its edits.

## Categories

The AI gives each document one of 13 categories (`src/lib/categories.js`). If that disagrees with
the detailed type it identified, the document needs attention. If a reviewer changes it, that
document is read again (Azure and OpenAI calls) with the new category and must be decided again.
Changing **Kind is wrong?** in the review reads that document again under the new kind, and takes
back any decision on it.

Power of attorney is a supporting document: it supplies no figures. Trust assets need approval.

- Any later change (a file, a decision, an entry) withdraws the verification.
- The verified record is shown on screen only. It is not saved or sent to another system.

## Limits

Up to **10 files** per case (`MAX_FILES`). A PDF holding several documents counts as one file.

Households live in the browser tab only: no database, no audit trail, and no record of who
verified. Reloading clears everything, and the app says so before it lets the tab go. Every file on
a household is treated as that one resident's.

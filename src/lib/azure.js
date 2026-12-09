"use strict";

/**
 * Azure Document Intelligence, prebuilt-layout, called over REST.
 *
 * Returns markdown (tables preserved) plus per-page text so a bundle can be
 * split by page later.
 *
 * Page limit: the free (F0) tier analyses only the first 2 pages of a file per
 * request, and says nothing about the rest. So when the caller knows how many
 * pages the file really has and Azure returned fewer, the remaining pages are
 * requested in chunks using the `pages` parameter and merged. Anything still
 * missing is reported in `missingPages`; it is never silently dropped.
 */

const config = require("./config");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_PAGES = config.maxPages;
const LOW_WORD = 0.8; // a word scored below this counts as low confidence
const CONCURRENCY = 2; // the free tier rate-limits polling hard; polling also backs off on 429

class OcrError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function analyzeOnce(buf, mime, pages) {
  const { endpoint, key, apiVersion, pollMs, timeoutMs } = config.azure;
  if (!endpoint || !key) {
    throw new OcrError("azure_not_configured", "Azure Document Intelligence is not configured (set AZURE_DI_ENDPOINT and AZURE_DI_KEY).");
  }

  let url = `${endpoint}/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=${apiVersion}&outputContentFormat=markdown`;
  if (pages) url += `&pages=${encodeURIComponent(pages)}`;

  let start;
  for (let attempt = 0; attempt < 4; attempt++) {
    start = await fetch(url, {
      method: "POST",
      headers: { "Ocp-Apim-Subscription-Key": key, "Content-Type": mime || "application/octet-stream" },
      body: buf,
    });
    if (start.status !== 429) break;
    const wait = Number(start.headers.get("retry-after")) || 2 * (attempt + 1);
    await sleep(Math.min(wait, 15) * 1000);
  }

  if (start.status !== 202) {
    throw new OcrError("ocr_rejected", `Azure OCR refused the file (${start.status}). ${trim(await safeText(start))}`);
  }
  const opUrl = start.headers.get("operation-location");
  if (!opUrl) throw new OcrError("ocr_failed", "Azure OCR did not return an operation to poll.");

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const res = await fetch(opUrl, { headers: { "Ocp-Apim-Subscription-Key": key } });
    if (res.status === 429) {
      // Rate limited while polling: wait as told and keep going. The job is still running.
      const header = Number(res.headers?.get?.("retry-after"));
      await sleep(header ? Math.min(header, 15) * 1000 : config.azure.rateLimitWaitMs);
      continue;
    }
    if (!res.ok) throw new OcrError("ocr_failed", `Azure OCR polling failed (${res.status}). ${trim(await safeText(res))}`);
    const body = await res.json();
    if (body.status === "succeeded") return shape(body.analyzeResult);
    if (body.status === "failed") {
      throw new OcrError("ocr_failed", `Azure OCR could not read this file: ${body.error?.message || "unknown error"}`);
    }
  }
  throw new OcrError("ocr_timeout", "Azure OCR took too long to respond.");
}

/** Normalise the Azure payload to what the pipeline needs. */
function shape(result) {
  const content = result?.content || "";
  const pages = (result?.pages || []).map((p) => {
    const span = p.spans?.[0];
    const text = span ? content.slice(span.offset, span.offset + span.length) : "";
    // Azure scores every word from 0 to 1. Keep a summary per page, not every word.
    const scores = (p.words || []).map((w) => w.confidence).filter((c) => typeof c === "number");
    const sum = scores.reduce((a, c) => a + c, 0);
    return {
      page: p.pageNumber, text, words: p.words?.length ?? 0,
      confidence: scores.length ? sum / scores.length : null,
      scored: scores.length,
      lowWords: scores.filter((c) => c < LOW_WORD).length,
    };
  });
  return { content, pages, tables: (result?.tables || []).length };
}

/**
 * @param {Buffer} buf
 * @param {string} mime
 * @param {{totalPages?: number|null}} [opts] real page count when known (PDF)
 */
async function analyzeLayout(buf, mime, opts = {}) {
  const first = await analyzeOnce(buf, mime, null);
  const total = Math.min(opts.totalPages || 0, MAX_PAGES);
  const got = first.pages.length;

  const finish = (pages, content, tables) => {
    const have = new Set(pages.map((p) => p.page));
    const real = opts.totalPages || null;
    const missingPages = real ? Array.from({ length: real }, (_, i) => i + 1).filter((n) => !have.has(n)) : [];
    return { content, pages, pageCount: real || pages.length || 1, tables, totalPages: real, missingPages };
  };

  if (!total || got >= total || got === 0) return finish(first.pages, first.content, first.tables);

  // Azure gave us fewer pages than the file has: fetch the rest in chunks.
  const step = Math.max(1, got);
  const ranges = [];
  for (let s = got + 1; s <= total; s += step) ranges.push([s, Math.min(s + step - 1, total)]);

  const chunks = [];
  const chunkErrors = [];
  for (let i = 0; i < ranges.length; i += CONCURRENCY) {
    const batch = ranges.slice(i, i + CONCURRENCY);
    const done = await Promise.all(
      batch.map(async ([a, b]) => {
        try {
          return { a, b, r: await analyzeOnce(buf, mime, a === b ? String(a) : `${a}-${b}`) };
        } catch (e) {
          chunkErrors.push(`pages ${a}-${b}: ${e.message}`);
          return { a, b, r: null }; // reported through missingPages
        }
      }),
    );
    chunks.push(...done);
  }

  const pages = [...first.pages];
  let tables = first.tables;
  for (const { a, b, r } of chunks) {
    if (!r) continue;
    tables += r.tables;
    const expected = Array.from({ length: b - a + 1 }, (_, i) => a + i);
    const returned = [...r.pages].sort((x, y) => x.page - y.page);
    const sameNumbering = returned.every((p) => expected.includes(p.page));
    returned.forEach((p, i) => {
      const num = sameNumbering ? p.page : expected[i];
      if (num && !pages.some((q) => q.page === num)) pages.push({ ...p, page: num });
    });
  }

  pages.sort((x, y) => x.page - y.page);
  const content = pages.map((p) => p.text).join("\n\n");
  const out = finish(pages, content, tables);
  out.chunkErrors = chunkErrors;
  return out;
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
const trim = (s) => (s || "").slice(0, 240);

module.exports = { analyzeLayout, OcrError, MAX_PAGES };

"use strict";

/** Azure OCR paging, against a fake that behaves like the free tier. */

const test = require("node:test");
const assert = require("node:assert");

const config = require("../src/lib/config");
config.azure.endpoint = "https://fake.test";
config.azure.key = "k";
config.azure.pollMs = 1;
config.azure.rateLimitWaitMs = 1;

const { analyzeLayout } = require("../src/lib/azure");

/**
 * Fake service: a document of `docPages` pages. Each request returns at most
 * `perRequest` pages (the F0 limit), starting from the requested pages.
 * `failFor` makes any request that includes that page fail.
 */
function fakeAzure({ docPages, perRequest = 2, failFor = null, relativeNumbering = false, rateLimitPolls = 0 }) {
  const ops = new Map();
  let limited = 0;
  const log = [];
  global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (init.method === "POST") {
      const param = u.searchParams.get("pages");
      log.push(param || "(all)");
      let wanted = [];
      if (!param) wanted = Array.from({ length: docPages }, (_, i) => i + 1);
      else for (const part of param.split(",")) {
        const [a, b] = part.split("-").map(Number);
        for (let n = a; n <= (b || a); n++) wanted.push(n);
      }
      const given = wanted.slice(0, perRequest);
      const id = String(ops.size + 1);
      ops.set(id, { given, fail: failFor != null && given.includes(failFor) });
      return { status: 202, headers: { get: (h) => (h.toLowerCase() === "operation-location" ? `https://fake.test/op/${id}` : null) }, text: async () => "" };
    }
    if (limited < rateLimitPolls) {
      limited++;
      return { ok: false, status: 429, headers: { get: () => null }, text: async () => "rate limited", json: async () => ({}) };
    }
    const op = ops.get(u.pathname.split("/").pop());
    if (op.fail) return { ok: true, json: async () => ({ status: "failed", error: { message: "boom" } }) };
    let content = "";
    const pages = op.given.map((n, i) => {
      const text = `TEXT-OF-PAGE-${n}`;
      const offset = content.length;
      content += text + "\n";
      return { pageNumber: relativeNumbering ? i + 1 : n, spans: [{ offset, length: text.length }], words: [1] };
    });
    return { ok: true, json: async () => ({ status: "succeeded", analyzeResult: { content, pages, tables: [] } }) };
  };
  return log;
}

test("free-tier cap: remaining pages are fetched in chunks and merged in order", async () => {
  const log = fakeAzure({ docPages: 6 });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 6 });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4, 5, 6]);
  assert.deepStrictEqual(r.missingPages, []);
  assert.strictEqual(r.pageCount, 6);
  assert.match(r.content, /PAGE-1[\s\S]*PAGE-3[\s\S]*PAGE-6/);
  assert.deepStrictEqual(log, ["(all)", "3-4", "5-6"]);
});

test("429 while polling is waited out, not treated as a failure (the S02 bug)", async () => {
  fakeAzure({ docPages: 6, rateLimitPolls: 5 });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 6 });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4, 5, 6]);
  assert.deepStrictEqual(r.missingPages, []);
  assert.deepStrictEqual(r.chunkErrors, []);
});

test("odd page counts are covered", async () => {
  fakeAzure({ docPages: 5 });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 5 });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(r.missingPages, []);
});

test("a failed chunk is reported as missing, never silently dropped", async () => {
  fakeAzure({ docPages: 6, failFor: 3 });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 6 });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 5, 6]);
  assert.deepStrictEqual(r.missingPages, [3, 4]);
});

test("chunks numbered from 1 are remapped to their real page numbers", async () => {
  fakeAzure({ docPages: 4, relativeNumbering: true });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 4 });
  assert.deepStrictEqual(r.pages.map((p) => p.page), [1, 2, 3, 4]);
  assert.strictEqual(r.pages[3].text, "TEXT-OF-PAGE-4");
});

test("full-tier service returns everything in one request", async () => {
  const log = fakeAzure({ docPages: 6, perRequest: 100 });
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 6 });
  assert.deepStrictEqual(log, ["(all)"]);
  assert.deepStrictEqual(r.missingPages, []);
});

test("unknown page count (images, Office files): no chunking, nothing invented", async () => {
  const log = fakeAzure({ docPages: 1 });
  const r = await analyzeLayout(Buffer.from("x"), "image/png", {});
  assert.deepStrictEqual(log, ["(all)"]);
  assert.deepStrictEqual(r.missingPages, []);
  assert.strictEqual(r.totalPages, null);
});

test("files over the page cap report the pages that were skipped", async () => {
  fakeAzure({ docPages: 110, perRequest: 200 }); // full tier returns everything in one go
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 110 });
  assert.deepStrictEqual(r.missingPages, []);
  fakeAzure({ docPages: 110, perRequest: 2 });
  const capped = await analyzeLayout(Buffer.from("x"), "application/pdf", { totalPages: 110 });
  assert.ok(capped.missingPages.length > 0);
  assert.ok(capped.missingPages.every((n) => n > 100));
});

test("word confidence is summarised per page", async () => {
  global.fetch = async (url, init = {}) => {
    if (init.method === "POST") return { status: 202, headers: { get: () => "https://fake.test/op/1" }, text: async () => "" };
    const words = [0.99, 0.95, 0.5, 0.9].map((confidence) => ({ confidence }));
    return { ok: true, json: async () => ({ status: "succeeded", analyzeResult: { content: "abc", pages: [{ pageNumber: 1, spans: [{ offset: 0, length: 3 }], words }], tables: [] } }) };
  };
  const r = await analyzeLayout(Buffer.from("x"), "application/pdf", {});
  assert.strictEqual(r.pages[0].scored, 4);
  assert.strictEqual(r.pages[0].lowWords, 1);
  assert.ok(Math.abs(r.pages[0].confidence - 0.835) < 1e-9);
});

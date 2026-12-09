"use strict";

const test = require("node:test");
const assert = require("node:assert");

process.env.APP_USERNAME = "";
process.env.APP_PASSWORD = "";
const { app } = require("../src/web");

let server, base;
test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (path, body, cookie) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body || {}) });

test("login is off when no username and password are set", async () => {
  const s = await (await fetch(base + "/api/session")).json();
  assert.deepStrictEqual([s.loginRequired, s.signedIn], [false, true]);
  assert.strictEqual((await fetch(base + "/api/status")).status, 200);
});

test("with a login set: API is closed until you sign in", async () => {
  process.env.APP_USERNAME = "reviewer";
  process.env.APP_PASSWORD = "correct horse";
  try {
    assert.strictEqual((await fetch(base + "/api/status")).status, 401);
    assert.strictEqual((await post("/api/evaluate", { analyses: [] })).status, 401);

    const wrong = await post("/api/login", { username: "reviewer", password: "nope" });
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual(wrong.headers.get("set-cookie"), null);

    const ok = await post("/api/login", { username: "reviewer", password: "correct horse" });
    assert.strictEqual(ok.status, 200);
    const cookie = ok.headers.get("set-cookie").split(";")[0];
    assert.match(ok.headers.get("set-cookie"), /HttpOnly/);

    assert.strictEqual((await fetch(base + "/api/status", { headers: { Cookie: cookie } })).status, 200);
    const forged = cookie.replace(/\.[0-9a-f]+$/, ".00");
    assert.strictEqual((await fetch(base + "/api/status", { headers: { Cookie: forged } })).status, 401);
    const expired = `nuaig_session=${Date.now() - 1000}.${cookie.split(".")[1]}`;
    assert.strictEqual((await fetch(base + "/api/status", { headers: { Cookie: expired } })).status, 401);

    const out = await post("/api/logout", {}, cookie);
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  } finally {
    process.env.APP_USERNAME = "";
    process.env.APP_PASSWORD = "";
  }
});

test("on Vercel without a password nobody can sign in", async () => {
  process.env.VERCEL = "1";
  try {
    assert.strictEqual((await fetch(base + "/api/status")).status, 401);
    assert.strictEqual((await post("/api/login", { username: "", password: "" })).status, 503);
  } finally {
    delete process.env.VERCEL;
  }
});

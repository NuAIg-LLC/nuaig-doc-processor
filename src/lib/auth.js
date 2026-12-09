"use strict";

/**
 * One shared login. The username and password come from APP_USERNAME and APP_PASSWORD.
 * A signed cookie keeps the person signed in, so nothing is stored on the server
 * (this also works on Vercel). Never commit the password.
 *
 * Login is on when both variables are set. On Vercel it is always on: without the
 * variables nobody can sign in, so the app stays locked instead of open.
 */

const crypto = require("crypto");

const HOURS = 12;
const COOKIE = "nuaig_session";

const user = () => process.env.APP_USERNAME || "";
const pass = () => process.env.APP_PASSWORD || "";
const configured = () => Boolean(user() && pass());
const required = () => configured() || Boolean(process.env.VERCEL);

const secret = () => process.env.SESSION_SECRET || process.env.AUTH_SECRET || crypto.createHash("sha256").update(`nuaig|${user()}|${pass()}`).digest("hex");
const sign = (text) => crypto.createHmac("sha256", secret()).update(text).digest("hex");

function same(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function signedIn(req) {
  if (!required()) return true;
  if (!configured()) return false;
  const [expires, mac] = String(cookieOf(req, COOKIE) || "").split(".");
  return Boolean(expires && mac && Number(expires) > Date.now() && same(mac, sign(expires)));
}

const flags = (req) => `Path=/; HttpOnly; SameSite=Lax${req.secure || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function routes(app, express) {
  app.get("/api/session", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ loginRequired: required(), signedIn: signedIn(req), configured: configured() || !required() });
  });

  app.post("/api/login", express.json({ limit: "10kb" }), async (req, res) => {
    if (!required()) return res.json({ ok: true });
    if (!configured()) return res.status(503).json({ error: "Login is not set up. Add APP_USERNAME and APP_PASSWORD in the host settings." });
    const { username, password } = req.body || {};
    const ok = same(username ?? "", user()) & same(password ?? "", pass()); // both are always checked
    if (!ok) {
      await delay(700); // slows down guessing
      return res.status(401).json({ error: "Wrong username or password." });
    }
    const expires = String(Date.now() + HOURS * 3600 * 1000);
    res.set("Set-Cookie", `${COOKIE}=${expires}.${sign(expires)}; Max-Age=${HOURS * 3600}; ${flags(req)}`);
    res.json({ ok: true });
  });

  app.post("/api/logout", (req, res) => {
    res.set("Set-Cookie", `${COOKIE}=; Max-Age=0; ${flags(req)}`);
    res.json({ ok: true });
  });

  // Everything else under /api needs a sign-in.
  app.use("/api", (req, res, next) => {
    if (signedIn(req)) return next();
    res.status(401).json({ error: "Please sign in." });
  });
}

module.exports = { routes, signedIn, required, configured };

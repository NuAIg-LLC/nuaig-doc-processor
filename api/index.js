"use strict";

/** Vercel entry point: every /api/* request is handled by the same Express app. */
module.exports = require("../src/web").app;

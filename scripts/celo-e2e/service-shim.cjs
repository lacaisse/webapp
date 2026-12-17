// SPDX-License-Identifier: AGPL-3.0-or-later
// For the rig's tsx scripts that call services directly: `server-only` is
// provided by Next at build time, so outside Next it resolves to nothing.
"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- loaded with node --require, so CommonJS */
const Module = require("node:module");
const empty = require.resolve("./empty.cjs");
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "server-only") return empty;
  return orig.call(this, request, ...rest);
};

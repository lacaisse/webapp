// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded with NODE_OPTIONS="--require <this file>" into the app (next dev)
// and into the rig's scripts. Fails closed: every outgoing HTTP request goes
// to 127.0.0.1 / localhost / *.localhost, or to an Alchemy chain host that is
// answered from the local anvil fork of that chain. Anything else is refused
// and written to $E2E_DIR/egress.log.
//
// Env: E2E_DIR, E2E_GNOSIS_RPC, E2E_CELO_RPC (http://127.0.0.1:<port>),
//      E2E_GNOSIS_FORK_BLOCK, E2E_CELO_FORK_BLOCK (the forks' first block).
// Faults: $E2E_DIR/faults.json, read on every request, e.g.
//   {"dropSendAnswer": 1}  forward one eth_sendRawTransaction, then lose the answer
//   {"refuseSend": 1}      refuse one eth_sendRawTransaction without forwarding it
//   {"exitAfterSend": 1}   forward one, then end the process (dies before the receipt)
//   {"exitBeforeSend": 1}  end the process instead of sending (hash stored, nothing sent)
//   {"celoDown": true}     every Celo RPC request fails like a network error, until removed
"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- loaded with node --require, so CommonJS */
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");

// Read by lib/rig-guard.mts: the scripts refuse to run without this.
globalThis.__CELO_E2E_PRELOAD__ = true;

// Set by up.sh (env.sh); the folder is the rig's own, created private there.
const DIR = process.env.E2E_DIR;
if (!DIR) throw new Error("e2e preload: E2E_DIR is not set (source env.sh from up.sh)");
const CHAINS = {
  "gnosis-mainnet.g.alchemy.com": { rpc: process.env.E2E_GNOSIS_RPC, fork: BigInt(process.env.E2E_GNOSIS_FORK_BLOCK || 0) },
  "celo-mainnet.g.alchemy.com": { rpc: process.env.E2E_CELO_RPC, fork: BigInt(process.env.E2E_CELO_FORK_BLOCK || 0) },
};
for (const c of Object.values(CHAINS)) {
  if (c.rpc && !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(c.rpc)) throw new Error(`e2e preload: chain RPC must be http://127.0.0.1:<port>, got ${c.rpc}`);
}

const isLocal = (h) => /^(127\.0\.0\.1|localhost|\[::1\]|::1|[a-z0-9.-]+\.localhost)$/i.test(h);
const log = (file, line) => {
  try {
    fs.appendFileSync(`${DIR}/${file}`, `${new Date().toISOString()} ${process.pid} ${line}\n`);
  } catch {}
};
const refuse = (what) => {
  log("egress.log", `REFUSED ${what}`);
  return new TypeError(`fetch failed (e2e interceptor refused ${what})`);
};

function faults() {
  try {
    return JSON.parse(fs.readFileSync(`${DIR}/faults.json`, "utf8"));
  } catch {
    return {};
  }
}
function takeFault(name) {
  const f = faults();
  if (!f[name]) return false;
  f[name] -= 1;
  fs.writeFileSync(`${DIR}/faults.json`, JSON.stringify(f), { mode: 0o600 });
  log("rpc.log", `FAULT ${name}`);
  return true;
}

const real = globalThis.fetch;
async function anvil(rpc, method, params) {
  const res = await real(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}
const hex = (n) => `0x${n.toString(16)}`;
const blockOf = (tag) => (typeof tag === "string" && /^0x[0-9a-f]+$/i.test(tag) ? BigInt(tag) : null);

// Did `address` exist (code) at the fork's first block? Cached per process.
const codeAtFork = new Map();
async function hadCodeAtFork(chain, address) {
  const key = `${chain.rpc}:${address.toLowerCase()}`;
  if (!codeAtFork.has(key)) {
    const r = await anvil(chain.rpc, "eth_getCode", [address, hex(chain.fork)]);
    codeAtFork.set(key, typeof r.result === "string" && r.result !== "0x");
  }
  return codeAtFork.get(key);
}

async function call(chain, req) {
  const { method, params = [] } = req;
  const answer = (result) => ({ jsonrpc: "2.0", id: req.id, result });
  const fail = (message) => ({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message } });
  if (method === "alchemy_getAssetTransfers") return answer({ transfers: [] });
  if (method === "alchemy_getTokenBalances") {
    const [address, tokens] = params;
    if (!Array.isArray(tokens)) return answer({ address, tokenBalances: [] });
    const tokenBalances = [];
    for (const t of tokens) {
      const r = await anvil(chain.rpc, "eth_call", [{ to: t, data: `0x70a08231${address.slice(2).toLowerCase().padStart(64, "0")}` }, "latest"]);
      tokenBalances.push({ contractAddress: t, tokenBalance: r.result ?? null, error: r.error ? r.error.message : null });
    }
    return answer({ address, tokenBalances });
  }
  if (method.startsWith("alchemy_")) return fail(`e2e: ${method} not emulated`);
  if (method === "eth_getProof") {
    // anvil answers eth_getProof with the upstream storage hash for an account
    // that existed at the fork and was changed locally (wrong); for accounts
    // created on the fork it computes the root from local storage (checked
    // against storage-root.ts). Refuse the first kind instead of lying.
    if (await hadCodeAtFork(chain, params[0])) {
      log("rpc.log", `eth_getProof refused for pre-fork account ${params[0]}`);
      return fail("e2e: eth_getProof of an account that existed before the fork is not reliable on anvil");
    }
  }
  if (method === "eth_getCode") {
    // Archive emulation: before the fork, an account without code at the fork
    // had none (the public RPC's state is pruned for old blocks).
    const b = blockOf(params[1]);
    if (b !== null && b < chain.fork && !(await hadCodeAtFork(chain, params[0]))) return answer("0x");
  }
  if (method === "eth_getLogs" && params[0] && typeof params[0].address === "string") {
    const q = params[0];
    const from = blockOf(q.fromBlock);
    if (from !== null && from <= chain.fork && !(await hadCodeAtFork(chain, q.address))) {
      const to = blockOf(q.toBlock);
      if (to !== null && to <= chain.fork) return answer([]);
      req = { ...req, params: [{ ...q, fromBlock: hex(chain.fork + 1n) }] };
    }
  }
  if (method === "eth_sendRawTransaction") {
    if (takeFault("refuseSend")) return fail("e2e: refused by fault injection");
    if (takeFault("exitBeforeSend")) process.exit(70);
    const r = await anvil(chain.rpc, method, params);
    log("rpc.log", `SEND ${chain.rpc} -> ${r.error ? "refused by the node" : "accepted"}`);
    if (takeFault("exitAfterSend")) process.exit(71);
    if (takeFault("dropSendAnswer")) throw new TypeError("fetch failed (e2e: answer lost after the node accepted the transaction)");
    return { ...r, id: req.id };
  }
  const r = await anvil(chain.rpc, req.method, req.params ?? []);
  return { ...r, id: req.id };
}

globalThis.fetch = async function e2eFetch(input, init) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw);
  if (isLocal(url.hostname)) return real(input, init);
  const chain = CHAINS[url.hostname];
  if (!chain || !chain.rpc) throw refuse(`${(init && init.method) || "GET"} ${url.host}`);
  if (chain.rpc === process.env.E2E_CELO_RPC && faults().celoDown) {
    log("rpc.log", "FAULT celoDown");
    throw new TypeError("fetch failed (e2e: Celo RPC down by fault injection)");
  }
  const text = init && typeof init.body === "string" ? init.body : typeof input === "object" && "text" in input ? await input.text() : "";
  const body = JSON.parse(text);
  const out = Array.isArray(body) ? await Promise.all(body.map((r) => call(chain, r))) : await call(chain, body);
  return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
};

// node:http / node:https (libraries that do not use fetch): local only.
for (const mod of [http, https]) {
  for (const fn of ["request", "get"]) {
    const orig = mod[fn];
    mod[fn] = function e2eRequest(...args) {
      const a = args[0];
      const host = typeof a === "string" || a instanceof URL ? new URL(a).hostname : (a && (a.hostname || a.host)) || "localhost";
      if (!isLocal(String(host).replace(/:\d+$/, ""))) throw refuse(`node:${mod === https ? "https" : "http"} ${host}`);
      return orig.apply(this, args);
    };
  }
}

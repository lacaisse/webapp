// SPDX-License-Identifier: AGPL-3.0-or-later
// The local chain: an anvil fork of Gnosis (chain 100) on 127.0.0.1, a small
// JSON-RPC proxy in front of it that answers the Alchemy-only `alchemy_*`
// methods from plain eth_calls, and `cast` for checks that do not go
// through the app. Nothing here ever sends a transaction to a live chain:
// the fork URL is only read by anvil, every write lands on the fork.

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, hashTypedData, keccak256, zeroAddress } from "viem";

import { freePort, log, onCleanup, run, start, waitFor } from "./proc.mjs";

export const FORK_URL_DEFAULT = "https://rpc.gnosischain.com";

export function findFoundry() {
  const dirs = [process.env.LC_E2E_FOUNDRY, "/tmp/lc2-foundry", join(process.env.HOME ?? "", ".foundry", "bin")].filter(Boolean);
  for (const d of dirs) if (existsSync(join(d, "anvil")) && existsSync(join(d, "cast"))) return d;
  throw new Error("anvil and cast not found: set LC_E2E_FOUNDRY to the folder holding them (Foundry ≥ 1.0)");
}

export async function rpc(url, method, params = []) {
  // The fork reads state it has not cached from the public upstream, which
  // now and then answers 502/503/429: retry those, nothing else.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = await res.json();
    if (json.error) {
      const msg = json.error.message ?? JSON.stringify(json.error);
      if (attempt < 5 && /HTTP error (5\d\d|429)|timed out|connection (reset|closed)/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw new Error(`${method}: ${msg}`);
    }
    return json.result;
  }
}

export async function startAnvil(runDir, { forkUrl, forkBlock }) {
  const foundry = findFoundry();
  const port = await freePort();
  const args = ["--fork-url", forkUrl, "--port", String(port), "--host", "127.0.0.1", "--chain-id", "100", "--silent"];
  if (forkBlock) args.push("--fork-block-number", String(forkBlock));
  start("anvil", join(foundry, "anvil"), args, { env: process.env, logFile: join(runDir, "anvil.log") });
  const url = `http://127.0.0.1:${port}`;
  await waitFor("anvil", async () => (await rpc(url, "eth_chainId")) === "0x64", { timeoutMs: 90_000, everyMs: 500 });
  const block = parseInt(await rpc(url, "eth_blockNumber"), 16);
  log("anvil fork of chain 100 at block", block, "on", url);
  const cast = (...a) => run(join(foundry, "cast"), [...a, "--rpc-url", url]).out.trim();
  return { url, port, block, cast };
}

async function erc20Read(upstream, token, functionName, args = []) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName, args });
  const out = await rpc(upstream, "eth_call", [{ to: token, data }, "latest"]);
  return decodeFunctionResult({ abi: erc20Abi, functionName, data: out });
}

/**
 * JSON-RPC proxy: `alchemy_*` answered here, everything else forwarded to
 * anvil. `knownTokens()` lists the token contracts reported for a
 * "erc20"/"DEFAULT_TOKENS" balance query. Every method seen is counted in
 * `stats` so the report can say what the app asked for.
 */
export async function startRpcProxy(upstream, { knownTokens }) {
  const stats = {};
  const answer = async (call) => {
    const { method, params = [], id } = call;
    stats[method] = (stats[method] ?? 0) + 1;
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    try {
      if (method === "alchemy_getTokenBalances") {
        const [owner, which] = params;
        const tokens = Array.isArray(which) ? which : knownTokens();
        const tokenBalances = [];
        for (const t of tokens) {
          try {
            const bal = await erc20Read(upstream, t, "balanceOf", [owner]);
            tokenBalances.push({ contractAddress: t.toLowerCase(), tokenBalance: `0x${bal.toString(16).padStart(64, "0")}`, error: null });
          } catch (e) {
            tokenBalances.push({ contractAddress: t.toLowerCase(), tokenBalance: null, error: String(e.message ?? e) });
          }
        }
        return ok({ address: owner, tokenBalances });
      }
      if (method === "alchemy_getTokenMetadata") {
        const t = getAddress(params[0]);
        const [name, symbol, decimals] = await Promise.all(
          ["name", "symbol", "decimals"].map((f) => erc20Read(upstream, t, f).catch(() => null)),
        );
        return ok({ name, symbol, decimals: decimals === null ? null : Number(decimals), logo: null });
      }
      if (method === "alchemy_getAssetTransfers") return ok({ transfers: [] });
      if (method.startsWith("alchemy_")) {
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `${method} is not faked by the harness` } };
      }
      const res = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(call),
      });
      return await res.json();
    } catch (e) {
      return { jsonrpc: "2.0", id, error: { code: -32000, message: String(e.message ?? e) } };
    }
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const out = Array.isArray(parsed) ? await Promise.all(parsed.map(answer)) : await answer(parsed);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
  const port = await freePort();
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  onCleanup("rpc proxy", () => new Promise((r) => server.close(() => r())));
  server.closeAllConnections?.();
  return { url: `http://127.0.0.1:${port}`, stats };
}

/** EIP-712 SafeTx hash (Safe ≥ 1.3), computed here, not by the app. */
export function safeTxHash({ chainId, safe, to, value, data, operation, nonce }) {
  return hashTypedData({
    domain: { chainId, verifyingContract: safe },
    types: {
      SafeTx: [
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "data", type: "bytes" },
        { name: "operation", type: "uint8" },
        { name: "safeTxGas", type: "uint256" },
        { name: "baseGas", type: "uint256" },
        { name: "gasPrice", type: "uint256" },
        { name: "gasToken", type: "address" },
        { name: "refundReceiver", type: "address" },
        { name: "nonce", type: "uint256" },
      ],
    },
    primaryType: "SafeTx",
    message: {
      to,
      value: BigInt(value),
      data,
      operation,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: BigInt(nonce),
    },
  });
}

export function erc20TransferData(to, units) {
  return encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, BigInt(units)] });
}

/** Reads through `cast` against the fork (not through the app). */
export function chainReads(cast) {
  const num = (s) => BigInt(s.split(" ")[0]);
  return {
    owners: (safe) => JSON.parse(cast("call", safe, "getOwners()(address[])").replace(/(0x[0-9a-fA-F]{40})/g, '"$1"')).map((a) => getAddress(a)),
    threshold: (safe) => Number(num(cast("call", safe, "getThreshold()(uint256)"))),
    nonce: (safe) => Number(num(cast("call", safe, "nonce()(uint256)"))),
    balance: (addr) => BigInt(cast("balance", addr)),
    tokenBalance: (token, addr) => num(cast("call", token, "balanceOf(address)(uint256)", addr)),
    code: (addr) => cast("code", addr),
  };
}

/**
 * Give `holder` `amount` of an ERC-20 on the fork by writing its balance
 * slot: tries the plain mapping slots 0..30 and the OpenZeppelin v5
 * namespaced ERC20 storage, keeps the one balanceOf reflects.
 */
export async function dealErc20(url, token, holder, amount) {
  const pad = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
  const value = pad(amount);
  const ozBase = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
  const candidates = [...Array.from({ length: 31 }, (_, i) => BigInt(i)), ozBase];
  for (const slot of candidates) {
    const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [getAddress(holder), slot]));
    const before = await rpc(url, "eth_getStorageAt", [token, key, "latest"]);
    await rpc(url, "anvil_setStorageAt", [token, key, value]);
    const bal = await erc20Read(url, token, "balanceOf", [getAddress(holder)]).catch(() => -1n);
    if (bal === BigInt(amount)) return slot;
    await rpc(url, "anvil_setStorageAt", [token, key, pad(before)]);
  }
  throw new Error(`could not find the balance slot of ${token}`);
}

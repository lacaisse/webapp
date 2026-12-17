// SPDX-License-Identifier: AGPL-3.0-or-later
// A local stand-in for the CoW Protocol orderbook (api.cow.fi/xdai), reached
// through the harness's proxies (the app keeps its real URL), and a settler
// that fills a pre-signed order on the fork the way a solver would.
//
// Quotes follow the fork's Chainlink EUR/USD feed (EURe ↔ WXDAI, 18 decimals
// both); `state.priceFactor` scales them (1 = market, 0.94 = below the
// app's 95 % floor). Order posts are answered with the uid recomputed from
// the posted fields, as the orderbook does.

import { createServer } from "node:http";

import { decodeFunctionResult, encodeFunctionData, encodePacked, getAddress, hashTypedData, parseAbi } from "viem";

import { rpc } from "./chain.mjs";
import { freePort, onCleanup, waitFor } from "./proc.mjs";

export const COW = {
  settlement: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41",
  vaultRelayer: "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110",
  eurUsdFeed: "0xab70BCB260073d036d1660201e9d5405F5829b7a",
};
export const EURE = "0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430";

const ORDER_TYPES = {
  Order: [
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "receiver", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyAmount", type: "uint256" },
    { name: "validTo", type: "uint32" },
    { name: "appData", type: "bytes32" },
    { name: "feeAmount", type: "uint256" },
    { name: "kind", type: "string" },
    { name: "partiallyFillable", type: "bool" },
    { name: "sellTokenBalance", type: "string" },
    { name: "buyTokenBalance", type: "string" },
  ],
};

const abi = parseAbi([
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function authenticator() view returns (address)",
  "function manager() view returns (address)",
  "function addSolver(address)",
  "function preSignature(bytes) view returns (uint256)",
  "function filledAmount(bytes) view returns (uint256)",
  "struct TradeData { uint256 sellTokenIndex; uint256 buyTokenIndex; address receiver; uint256 sellAmount; uint256 buyAmount; uint32 validTo; bytes32 appData; uint256 feeAmount; uint256 flags; uint256 executedAmount; bytes signature; }",
  "struct Interaction { address target; uint256 value; bytes callData; }",
  "function settle(address[] tokens, uint256[] clearingPrices, TradeData[] trades, Interaction[][3] interactions)",
]);

async function call(url, to, functionName, args = []) {
  const data = encodeFunctionData({ abi, functionName, args });
  const out = await rpc(url, "eth_call", [{ to, data }, "latest"]);
  return decodeFunctionResult({ abi, functionName, data: out });
}

/** The fork's EUR/USD answer (8 decimals). */
export async function eurUsd(rpcUrl) {
  const [, answer] = await call(rpcUrl, COW.eurUsdFeed, "latestRoundData");
  return answer;
}

export function orderUid(order, owner) {
  const digest = hashTypedData({
    domain: { name: "Gnosis Protocol", version: "v2", chainId: 100, verifyingContract: COW.settlement },
    types: ORDER_TYPES,
    primaryType: "Order",
    message: {
      sellToken: getAddress(order.sellToken),
      buyToken: getAddress(order.buyToken),
      receiver: getAddress(order.receiver),
      sellAmount: BigInt(order.sellAmount),
      buyAmount: BigInt(order.buyAmount),
      validTo: Number(order.validTo),
      // The post carries the document in appData and its hash in appDataHash.
      appData: order.appDataHash ?? order.appData,
      feeAmount: BigInt(order.feeAmount ?? 0),
      kind: order.kind,
      partiallyFillable: Boolean(order.partiallyFillable),
      sellTokenBalance: order.sellTokenBalance ?? "erc20",
      buyTokenBalance: order.buyTokenBalance ?? "erc20",
    },
  });
  return encodePacked(["bytes32", "address", "uint32"], [digest, getAddress(owner), Number(order.validTo)]).toLowerCase();
}

export async function startCowApi(rpcUrl) {
  const state = { priceFactor: 1, quotes: 0, orders: new Map(), calls: [] };
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-appcode",
  };
  const send = (res, status, json) => res.writeHead(status, { "content-type": "application/json", ...cors }).end(JSON.stringify(json));
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    state.calls.push(`${req.method} ${u.pathname}`);
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    let body = {};
    if (req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return send(res, 400, { errorType: "InvalidJson" });
      }
    }
    try {
      if (req.method === "POST" && u.pathname.endsWith("/api/v1/quote")) {
        state.quotes++;
        const answer = await eurUsd(rpcUrl);
        const sell = BigInt(body.sellAmountBeforeFee);
        const eureToUsd = getAddress(body.sellToken) === getAddress(EURE);
        const market = eureToUsd ? (sell * answer) / 10n ** 8n : (sell * 10n ** 8n) / answer;
        const buy = (market * BigInt(Math.round(state.priceFactor * 10_000))) / 10_000n;
        const now = Math.floor(Date.now() / 1000);
        return send(res, 200, {
          quote: {
            sellToken: body.sellToken,
            buyToken: body.buyToken,
            receiver: body.receiver ?? body.from,
            sellAmount: sell.toString(),
            buyAmount: buy.toString(),
            validTo: now + 600,
            appData: body.appData,
            appDataHash: body.appDataHash,
            feeAmount: "0",
            kind: "sell",
            partiallyFillable: false,
            sellTokenBalance: "erc20",
            buyTokenBalance: "erc20",
            signingScheme: body.signingScheme ?? "presign",
          },
          from: body.from,
          expiration: new Date((now + 600) * 1000).toISOString(),
          id: state.quotes,
          verified: true,
        });
      }
      if (req.method === "POST" && u.pathname.endsWith("/api/v1/orders")) {
        const uid = orderUid(body, body.from);
        if (state.orders.has(uid)) return send(res, 400, { errorType: "DuplicatedOrder", description: "order already exists" });
        state.orders.set(uid, { ...body, uid });
        return send(res, 201, uid);
      }
      const m = u.pathname.match(/\/api\/v1\/orders\/(0x[0-9a-fA-F]+)$/);
      if (req.method === "GET" && m) {
        const o = state.orders.get(m[1].toLowerCase());
        return o ? send(res, 200, { ...o, status: "open" }) : send(res, 404, { errorType: "NotFound" });
      }
      return send(res, 404, { errorType: "NotFound", description: `not faked: ${req.method} ${u.pathname}` });
    } catch (e) {
      return send(res, 500, { errorType: "Harness", description: String(e.message ?? e) });
    }
  });
  const port = await freePort();
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  onCleanup("cow api fake", () => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(() => r()));
  });
  return { url: `http://127.0.0.1:${port}`, state };
}

export async function preSignature(rpcUrl, uid) {
  return call(rpcUrl, COW.settlement, "preSignature", [uid]);
}

export async function filledAmount(rpcUrl, uid) {
  return call(rpcUrl, COW.settlement, "filledAmount", [uid]);
}

async function send(rpcUrl, from, to, data, value = 0n) {
  await rpc(rpcUrl, "anvil_setBalance", [from, "0x" + (10n ** 21n).toString(16)]);
  await rpc(rpcUrl, "anvil_impersonateAccount", [from]);
  const hash = await rpc(rpcUrl, "eth_sendTransaction", [{ from, to, data, value: `0x${value.toString(16)}`, gas: "0x1E8480" }]);
  await rpc(rpcUrl, "anvil_stopImpersonatingAccount", [from]);
  const receipt = await waitFor(`receipt ${hash}`, () => rpc(rpcUrl, "eth_getTransactionReceipt", [hash]), { timeoutMs: 120_000, everyMs: 200 });
  if (receipt.status !== "0x1") throw new Error(`transaction ${hash} to ${to} reverted`);
  return hash;
}

/**
 * Fill a pre-signed sell order on the fork: the settlement contract gets
 * the buy token (`fundBuy` pays it in), a solver added through the
 * authenticator's manager calls settle() with clearing prices that give the
 * order exactly its buyAmount.
 */
export async function settleOnFork(rpcUrl, order, { fundBuy, solver }) {
  const auth = await call(rpcUrl, COW.settlement, "authenticator");
  const manager = await call(rpcUrl, auth, "manager");
  await send(rpcUrl, manager, auth, encodeFunctionData({ abi, functionName: "addSolver", args: [solver] }));
  await fundBuy(BigInt(order.buyAmount));
  const tokens = [getAddress(order.sellToken), getAddress(order.buyToken)];
  const trade = {
    sellTokenIndex: 0n,
    buyTokenIndex: 1n,
    receiver: getAddress(order.receiver),
    sellAmount: BigInt(order.sellAmount),
    buyAmount: BigInt(order.buyAmount),
    validTo: Number(order.validTo),
    appData: order.appDataHash ?? order.appData,
    feeAmount: 0n,
    flags: 3n << 5n, // sell, fill-or-kill, erc20 balances, pre-sign
    executedAmount: 0n,
    signature: getAddress(order.from),
  };
  const data = encodeFunctionData({
    abi,
    functionName: "settle",
    args: [tokens, [BigInt(order.buyAmount), BigInt(order.sellAmount)], [trade], [[], [], []]],
  });
  return send(rpcUrl, solver, COW.settlement, data);
}

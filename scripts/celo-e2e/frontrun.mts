// SPDX-License-Identifier: AGPL-3.0-or-later
// "Somebody else" on the Celo fork, before La Caisse activates a Safe there.
//   bare   <gnosisSafeId>: createProxyWithNonce of the founding setup (the
//          Safe the activation would create, with nothing run on it).
//   rigged <gnosisSafeId> <key1,key2,...>: the same proxy, then a nonce-0
//          execTransaction signed by founding EOAs (keys given; throwaway)
//          that enables a module of the attacker's.
// Sends straight to the local Celo anvil ($E2E_CELO_RPC) from a fresh key.
import "./lib/rig-guard.mjs";

import { createWalletClient, createPublicClient, encodeFunctionData, getAddress, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";

import { prisma } from "@/services/db/prisma";
import { SAFE_ABI, SAFE_PROXY_FACTORY_ABI } from "@/services/safe/abi";
import { CELO_CHAIN_ID, safeContractsFor } from "@/services/safe/config";
import { buildSafeTx, safeSetupData, safeTxHash } from "@/services/safe/safe-tx";

const [mode, safeId, keys = ""] = process.argv.slice(2);
const rpc = process.env.E2E_CELO_RPC!;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rpc)) throw new Error("E2E_CELO_RPC must be a local anvil");
const row = await prisma.fundSafe.findUniqueOrThrow({ where: { id: safeId } });
const owners = (row.setupOwners as string[]).map((o) => getAddress(o));
const c = safeContractsFor(CELO_CHAIN_ID);
const initializer = safeSetupData({ owners, threshold: BigInt(row.setupThreshold!), fallbackHandler: c.fallbackHandler });
const attacker = privateKeyToAccount(generatePrivateKey());
const pub = createPublicClient({ chain: celo, transport: http(rpc) });
await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: [attacker.address, "0x8AC7230489E80000"] }) });
const wallet = createWalletClient({ chain: celo, transport: http(rpc), account: attacker });
if (!(await pub.getCode({ address: getAddress(row.address) }))) {
  const h1 = await wallet.writeContract({
    address: c.proxyFactory, abi: SAFE_PROXY_FACTORY_ABI, functionName: "createProxyWithNonce",
    args: [c.singleton, initializer, BigInt(row.saltNonce)],
  });
  const r1 = await pub.waitForTransactionReceipt({ hash: h1 });
  console.log("proxy", r1.status, "at", row.address);
}
if (mode === "rigged") {
  const safe = getAddress(row.address);
  const tx = buildSafeTx({ to: safe, data: encodeFunctionData({ abi: parseAbi(["function enableModule(address)"]), functionName: "enableModule", args: [attacker.address] }), nonce: BigInt(0) });
  const hash = safeTxHash({ chainId: CELO_CHAIN_ID, safeAddress: safe, tx });
  const signers = keys.split(",").map((k) => privateKeyToAccount(k as Hex)).sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  let sigs = "0x";
  for (const s of signers) sigs += (await s.sign({ hash })).slice(2);
  const h2 = await wallet.writeContract({
    address: safe, abi: SAFE_ABI, functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, sigs as Hex],
  });
  const r2 = await pub.waitForTransactionReceipt({ hash: h2 });
  console.log("rigged exec", r2.status, "module", attacker.address);
}
await prisma.$disconnect();

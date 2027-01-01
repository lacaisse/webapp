// SPDX-License-Identifier: AGPL-3.0-or-later
// The sweep on a local anvil, never a live chain:
//   anvil --port <port> --chain-id 100      (or 42220)
//   SWEEP_ANVIL_RPC_URL=http://127.0.0.1:<port> npx vitest run services/safe/relayer-sweep.anvil.test.ts
// The node must be local and answer anvil_* methods; its chain id picks the
// chain under test. Only the database is mocked.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPublicClient, http, numberToHex, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => {
  const none = { count: async () => 0 };
  return { prisma: { fundSafe: none, fundSafeTransaction: none, fundConversion: none } };
});

import { sweepChain, sweepPreview } from "@/services/safe/relayer-sweep";

const ANVIL = process.env.SWEEP_ANVIL_RPC_URL?.trim();

describe.runIf(!!ANVIL)("relayer sweep on anvil", () => {
  const key = generatePrivateKey();
  const from = privateKeyToAccount(key).address;
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const client = createPublicClient({ transport: http(ANVIL) });
  let chainId = 0;

  beforeAll(async () => {
    if (!["127.0.0.1", "localhost"].includes(new URL(ANVIL!).hostname)) {
      throw new Error("SWEEP_ANVIL_RPC_URL must be a local node");
    }
    chainId = await client.getChainId();
    expect([100, 42220]).toContain(chainId);
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", ANVIL);
    vi.stubEnv("LOCAL_CHAIN_ID", undefined);
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", key);
    vi.stubEnv("SAFE_RELAYER_SWEEP_TO", to);
    await client.request({ method: "anvil_setBalance" as never, params: [from, numberToHex(parseEther("3"))] as never });
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("leaves exactly the reserve, delivers exactly the amount, and runs once", async () => {
    const preview = await sweepPreview();
    if (!preview.configured) throw new Error("not configured");
    const planned = preview.chains.find((c) => c.chainId === chainId)!;
    expect(planned).toMatchObject({ balanceWei: String(parseEther("3")), blocked: null });

    const res = await sweepChain({ chainId, expectedFrom: from, expectedTo: to });
    if (!res.ok) throw new Error(res.code);
    expect(await client.getBalance({ address: from })).toBe(BigInt(planned.reserveWei));
    expect(await client.getBalance({ address: to })).toBe(BigInt(res.sentWei));
    const receipt = await client.getTransactionReceipt({ hash: res.txHash as `0x${string}` });
    expect(BigInt(res.sentWei) + receipt.gasUsed * receipt.effectiveGasPrice + BigInt(planned.reserveWei)).toBe(
      parseEther("3"),
    );

    expect(await sweepChain({ chainId, expectedFrom: from, expectedTo: to })).toEqual({ ok: false, code: "too_little" });
  });
});

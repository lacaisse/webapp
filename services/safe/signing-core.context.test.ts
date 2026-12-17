// SPDX-License-Identifier: AGPL-3.0-or-later
// The signing core with the REAL txContextFor: one registered token that
// answers oddly (too many decimals, no decimals) or cannot be read now must
// not stop owner changes, rejections or transfers of other tokens; a transfer
// of an unreadable token is "could not be checked now", never a mismatch.
import {
  ContractFunctionExecutionError,
  ContractFunctionZeroDataError,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  HttpRequestError,
  toHex,
} from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  fundSafeTransaction: { findUnique: vi.fn() },
  fundMember: { findUnique: vi.fn() },
  fundSafeOwner: { findMany: vi.fn() },
  fundPasskeySigner: { updateMany: vi.fn() },
  fund: { findUnique: vi.fn() },
  fundDisplayToken: { findMany: vi.fn() },
  fundConversion: { findFirst: vi.fn() },
}));
vi.mock("@/services/db/prisma", () => ({ prisma: db }));
const readContract = vi.hoisted(() => vi.fn());
vi.mock("@/services/safe/relayer", () => ({
  passkeySignerCodeState: vi.fn(async () => "match"),
  deployPasskeySigner: vi.fn(),
  isRelayerConfigured: () => true,
  publicClientFor: () => ({ readContract }),
}));
vi.mock("@/services/safe/alerts", () => ({ notifySafe: vi.fn() }));
vi.mock("@/services/safe/proposals", () => ({
  signTransactionWithPasskey: vi.fn(),
  requireMatchCurrent: vi.fn(async () => {}),
  requireNotLoneOwnerChange: vi.fn(async () => {}),
}));

import { passkeyVerifiersFor } from "@/services/safe/config";
import { swapOwnerData } from "@/services/safe/safe-tx";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";
import { prepareSigning } from "@/services/safe/signing-core";
import { safeTxHashes } from "@/services/safe/verify/decode";
import type { RawSafeTx } from "@/services/safe/verify/types";

const SAFE = getAddress(`0x${"ab".repeat(20)}`);
const FUND_TOKEN = getAddress(`0x${"33".repeat(20)}`);
const ODD = getAddress(`0x${"77".repeat(20)}`);
const RECIPIENT = getAddress(`0x${"99".repeat(20)}`);
const O1 = getAddress(`0x${"a1".repeat(20)}`);
const O2 = getAddress(`0x${"a2".repeat(20)}`);
const V = passkeyVerifiersFor(100);
const x = `0x${"a1".repeat(32)}`;
const y = `0x${"02".repeat(32)}`;
const address = derivePasskeySignerAddress({ chainId: 100, x: BigInt(x), y: BigInt(y), verifiers: V });
const key = {
  id: "pk1", fundId: "f", userId: "u", address, credentialId: "Y3JlZA", publicKeyX: x, publicKeyY: y,
  verifiers: toHex(V, { size: 22 }), counter: 0, backupEligible: true, backupState: true, transports: null,
  deployedAt: new Date(), replacedAt: null, rpId: null, createdAt: new Date(),
};

function transfer(token: typeof FUND_TOKEN, tokenKey: string) {
  return {
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [RECIPIENT, BigInt(1_500_000)] }),
    to: token,
    summary: {
      kind: "TOKEN_TRANSFER", amount: "1.5", recipient: RECIPIENT, recipientLabel: null,
      token: tokenKey, symbol: "T", contract: token,
    },
  };
}

function row(kind: string, t?: ReturnType<typeof transfer>) {
  const data = t?.data ?? (kind === "SWAP_OWNER" ? swapOwnerData([address, O1], O1, O2) : "0x");
  const raw: RawSafeTx = { chainId: 100, safeAddress: SAFE, to: t?.to ?? SAFE, value: "0", data, operation: 0, nonce: 3 };
  const summary =
    t?.summary ??
    (kind === "SWAP_OWNER"
      ? { kind, oldOwner: O1, oldOwnerLabel: null, newOwner: O2, newOwnerLabel: null }
      : { kind: "REJECTION", rejectsNonce: 3 });
  return {
    id: "t", kind, status: "PENDING", ...raw, safeTxHash: safeTxHashes(raw).safeTxHash, conversionId: null,
    signatures: [], summary,
    safe: { id: "s", fundId: "f", chainId: 100, address: SAFE, status: "ACTIVE", archivedAt: null, fund: { domain: "a.lacaisse.eu" } },
  };
}

type Odd = "200" | "nodata" | "transport";
function oddRead(odd: Odd) {
  readContract.mockImplementation(async (a: { address: string }) => {
    if (a.address !== ODD) return 6;
    if (odd === "200") return 200;
    if (odd === "nodata") {
      throw new ContractFunctionExecutionError(new ContractFunctionZeroDataError({ functionName: "decimals" }), {
        abi: erc20Abi, functionName: "decimals", contractAddress: ODD,
      });
    }
    throw new HttpRequestError({ url: "https://rpc.example/v2/secretkey123", status: 503 });
  });
}

const sign = () =>
  prepareSigning({ userId: "u", transactionId: "t", fundId: "f", expectedOrigin: "https://f.lacaisse.eu" }).then(
    () => "signable",
    (e: { code?: string }) => e.code ?? "error",
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db.fundMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  db.fundSafeOwner.findMany.mockResolvedValue([{ address, passkey: key }]);
  db.fund.findUnique.mockResolvedValue({ tokenAddress: FUND_TOKEN, tokenSymbol: "T", tokenChainId: 100 });
  db.fundDisplayToken.findMany.mockResolvedValue([{ address: ODD, symbol: "ODD" }]);
});

describe("signing with one odd registered token", () => {
  for (const odd of ["200", "nodata", "transport"] as const) {
    it(`rejections and owner changes stay signable (${odd})`, async () => {
      oddRead(odd);
      for (const kind of ["REJECTION", "SWAP_OWNER"]) {
        db.fundSafeTransaction.findUnique.mockResolvedValue(row(kind));
        expect(await sign()).toBe("signable");
      }
      // They never load the token context at all.
      expect(readContract).not.toHaveBeenCalled();
    });

    it(`a transfer of the fund token stays signable (${odd})`, async () => {
      oddRead(odd);
      db.fundSafeTransaction.findUnique.mockResolvedValue(row("TOKEN_TRANSFER", transfer(FUND_TOKEN, "fund")));
      expect(await sign()).toBe("signable");
    });
  }

  it("a transfer of a token with odd decimals is refused as a mismatch", async () => {
    oddRead("200");
    db.fundSafeTransaction.findUnique.mockResolvedValue(
      row("TOKEN_TRANSFER", transfer(ODD, `custom:${ODD.toLowerCase()}`)),
    );
    expect(await sign()).toBe("tx_mismatch");
    oddRead("nodata");
    expect(await sign()).toBe("tx_mismatch");
  });

  it("a transfer of a token that cannot be read now is temporary, not a mismatch", async () => {
    oddRead("transport");
    db.fundSafeTransaction.findUnique.mockResolvedValue(
      row("TOKEN_TRANSFER", transfer(ODD, `custom:${ODD.toLowerCase()}`)),
    );
    expect(await sign()).toBe("relayer_failed");
  });

  it("the fund token itself unreadable now: its transfer is temporary too", async () => {
    readContract.mockImplementation(async (a: { address: string }) => {
      if (a.address === FUND_TOKEN) throw new HttpRequestError({ url: "https://rpc.example", status: 503 });
      return 6;
    });
    db.fundSafeTransaction.findUnique.mockResolvedValue(row("TOKEN_TRANSFER", transfer(FUND_TOKEN, "fund")));
    expect(await sign()).toBe("relayer_failed");
  });
});

describe("signing on a Safe whose address differs from its setup", () => {
  it("is refused with address_mismatch before anything is checked or signed", async () => {
    const r = row("REJECTION");
    db.fundSafeTransaction.findUnique.mockResolvedValue({
      ...r,
      safe: { ...r.safe, saltNonce: "1", setupOwners: [O1, O2], setupThreshold: 2 },
    });
    expect(await sign()).toBe("address_mismatch");
  });
});

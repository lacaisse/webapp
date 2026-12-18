// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CELO_CHAIN_ID,
  GNOSIS_CHAIN_ID,
  chainLabel,
  explorerAddressUrl,
  lowGasWei,
  multiSendCallOnlyFor,
  nativeSymbol,
  queueServiceBaseUrl,
  safeContractsFor,
  safePasskeyContractsFor,
  safeWalletUrl,
  txServiceBaseUrl,
} from "./config";

const ADDRESS = "0x1111111111111111111111111111111111111111";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("chain config", () => {
  it("uses the same contracts on Gnosis and Celo", () => {
    expect(safeContractsFor(CELO_CHAIN_ID)).toEqual(safeContractsFor(GNOSIS_CHAIN_ID));
    expect(safePasskeyContractsFor(CELO_CHAIN_ID)).toEqual(safePasskeyContractsFor(GNOSIS_CHAIN_ID));
    expect(multiSendCallOnlyFor(CELO_CHAIN_ID)).toBe(multiSendCallOnlyFor(GNOSIS_CHAIN_ID));
  });

  it("names each chain, its coin and its low-gas line", () => {
    expect([chainLabel(100), nativeSymbol(100), lowGasWei(100)]).toEqual([
      "Gnosis",
      "xDAI",
      BigInt("50000000000000000"),
    ]);
    expect([chainLabel(42220), nativeSymbol(42220), lowGasWei(42220)]).toEqual([
      "Celo",
      "CELO",
      BigInt("1000000000000000000"),
    ]);
    expect(() => chainLabel(1)).toThrow(/Unsupported Safe chain/);
  });

  it("links to Safe{Wallet} and the explorer of each chain", () => {
    expect(safeWalletUrl(100, ADDRESS)).toBe(`https://app.safe.global/home?safe=gno:${ADDRESS}`);
    expect(safeWalletUrl(42220, ADDRESS)).toBe(`https://app.safe.global/home?safe=celo:${ADDRESS}`);
    expect(explorerAddressUrl(100, ADDRESS)).toBe(`https://gnosisscan.io/address/${ADDRESS}`);
    expect(explorerAddressUrl(42220, ADDRESS)).toBe(`https://celoscan.io/address/${ADDRESS}`);
  });
});

describe("txServiceBaseUrl", () => {
  it("defaults to the hosted services", () => {
    vi.stubEnv("SAFE_TX_SERVICE_URL", "");
    vi.stubEnv("SAFE_TX_SERVICE_URL_CELO", "");
    expect(txServiceBaseUrl(100)).toBe("https://api.safe.global/tx-service/gno/api");
    expect(txServiceBaseUrl(42220)).toBe("https://api.safe.global/tx-service/celo/api");
    expect(txServiceBaseUrl(1)).toBeNull();
  });

  it("keeps each override to its own chain", () => {
    vi.stubEnv("SAFE_TX_SERVICE_URL", "https://gno.example/api/");
    vi.stubEnv("SAFE_TX_SERVICE_URL_CELO", "");
    expect(txServiceBaseUrl(100)).toBe("https://gno.example/api");
    expect(txServiceBaseUrl(42220)).toBe("https://api.safe.global/tx-service/celo/api");
    vi.stubEnv("SAFE_TX_SERVICE_URL", "");
    vi.stubEnv("SAFE_TX_SERVICE_URL_CELO", "https://celo.example/api");
    expect(txServiceBaseUrl(42220)).toBe("https://celo.example/api");
    expect(txServiceBaseUrl(100)).toBe("https://api.safe.global/tx-service/gno/api");
  });
});

describe("queueServiceBaseUrl", () => {
  it("defaults to the hosted Queue Service for the chains we mirror", () => {
    vi.stubEnv("SAFE_QUEUE_SERVICE_URL", "");
    expect(queueServiceBaseUrl(100)).toBe("https://api.safe.global/queue");
    expect(queueServiceBaseUrl(42220)).toBe("https://api.safe.global/queue");
    expect(queueServiceBaseUrl(1)).toBeNull();
    expect(queueServiceBaseUrl(31337)).toBeNull();
  });

  it("applies one override to both chains, trailing slashes trimmed", () => {
    vi.stubEnv("SAFE_QUEUE_SERVICE_URL", "http://127.0.0.1:4010");
    expect(queueServiceBaseUrl(100)).toBe("http://127.0.0.1:4010");
    expect(queueServiceBaseUrl(42220)).toBe("http://127.0.0.1:4010");
    vi.stubEnv("SAFE_QUEUE_SERVICE_URL", " https://queue.example/base// ");
    expect(queueServiceBaseUrl(100)).toBe("https://queue.example/base");
    expect(queueServiceBaseUrl(42220)).toBe("https://queue.example/base");
    expect(queueServiceBaseUrl(1)).toBeNull();
    expect(queueServiceBaseUrl(31337)).toBeNull();
  });
});

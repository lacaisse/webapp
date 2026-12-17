// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { alchemyRpc, localChainRpcUrl } from "./client";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("localChainRpcUrl", () => {
  it("is null when unset", () => {
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", "");
    expect(localChainRpcUrl()).toBeNull();
  });

  it("accepts http on 127.0.0.1 or localhost", () => {
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", "http://127.0.0.1:8551");
    expect(localChainRpcUrl()).toBe("http://127.0.0.1:8551/");
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", "http://localhost:8545/rpc");
    expect(localChainRpcUrl()).toBe("http://localhost:8545/rpc");
  });

  it("refuses any other host or scheme", () => {
    for (const v of [
      "https://127.0.0.1:8551",
      "http://10.0.0.1:8545",
      "http://localhost.example.com",
      "http://user:pw@localhost:8545",
      "http://[::1]:8545",
      "not a url",
    ]) {
      vi.stubEnv("LOCAL_CHAIN_RPC_URL", v);
      expect(() => localChainRpcUrl(), v).toThrow();
    }
  });

  it("with LOCAL_CHAIN_ID, applies to that chain only", () => {
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", "http://127.0.0.1:8551");
    vi.stubEnv("LOCAL_CHAIN_ID", "42220");
    expect(localChainRpcUrl(42220)).toBe("http://127.0.0.1:8551/");
    expect(localChainRpcUrl(100)).toBeNull();
    vi.stubEnv("LOCAL_CHAIN_ID", "gnosis");
    expect(() => localChainRpcUrl(100)).toThrow();
  });

  it("replaces the Alchemy endpoint in alchemyRpc", async () => {
    vi.stubEnv("LOCAL_CHAIN_RPC_URL", "http://127.0.0.1:8551");
    vi.stubEnv("ALCHEMY_API_KEY", "");
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ result: "0x64" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(alchemyRpc<string>("gnosis-mainnet", "eth_chainId", [])).resolves.toBe("0x64");
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:8551/");
  });
});

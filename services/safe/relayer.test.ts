// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  hexToBigInt,
  toHex,
  type Log,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  publicClient: {
    getCode: vi.fn(),
    readContract: vi.fn(),
    simulateContract: vi.fn(),
    estimateContractGas: vi.fn(),
    waitForTransactionReceipt: vi.fn(),
    getBalance: vi.fn(),
    getBlockNumber: vi.fn(),
    request: vi.fn(),
    getStorageAt: vi.fn(),
    call: vi.fn(),
  },
  walletClient: {
    account: { address: "0x0000000000000000000000000000000000000abc" },
    writeContract: vi.fn(),
  },
}));

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => mocks.publicClient),
    createWalletClient: vi.fn(() => mocks.walletClient),
  };
});

import { SAFE_ABI } from "@/services/safe/abi";
import { SAFE_CONTRACTS_BY_CHAIN } from "@/services/safe/config";
import {
  EXECUTION_SCAN_CHUNK_BLOCKS,
  EXEC_GAS_CAP,
  deployPasskeySigner,
  deploySafe,
  describeSafeConfigDrift,
  hasContractCode,
  passkeySignerCodeState,
  readSafeConfig,
  errorTxHash,
  execSafeTransaction,
  findSafeExecution,
  isRelayerConfigured,
  mapSimulationError,
  readSafeState,
  relayerAddress,
  simulateSafeTransaction,
  verifyPasskeySignatureForSigner,
} from "@/services/safe/relayer";
import { safeAddressFor, SAFE_PROXY_CREATION_CODE_1_4_1 } from "@/services/safe/safe-address";
import { buildSafeTx } from "@/services/safe/safe-tx";
import { derivePasskeySignerAddress } from "@/services/safe/signer-address";
import { SafeError, type Address, type Hex } from "@/services/safe/types";

// Hardhat's well-known test account #0 key (public, never funded on Gnosis).
const TEST_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SAFE: Address = "0x8AD5a865cc1942B1b2b36C186403f89bfF512aA0";
const TX_HASH = `0x${"11".repeat(32)}` as Hex;
const SIGS = `0x${"cd".repeat(64)}1b` as Hex;
const tx = buildSafeTx({ to: TEST_ADDR, nonce: BigInt(0) });

function revertError(reason: string) {
  const data = encodeErrorResult({
    abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }],
    errorName: "Error",
    args: [reason],
  });
  const cause = new ContractFunctionRevertedError({
    abi: SAFE_ABI,
    data,
    functionName: "execTransaction",
  });
  return new ContractFunctionExecutionError(cause, {
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, BigInt(0), BigInt(0), BigInt(0), tx.gasToken, tx.refundReceiver, SIGS],
    contractAddress: SAFE,
  });
}

function executionLog(eventName: "ExecutionSuccess" | "ExecutionFailure", address: Address): Log {
  return {
    address,
    topics: encodeEventTopics({ abi: SAFE_ABI, eventName, args: { txHash: TX_HASH } }) as [
      Hex,
      ...Hex[],
    ],
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(0)]),
    blockHash: TX_HASH,
    blockNumber: BigInt(1),
    logIndex: 0,
    transactionHash: TX_HASH,
    transactionIndex: 0,
    removed: false,
  };
}

beforeEach(() => {
  vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", TEST_KEY);
  vi.stubEnv("ALCHEMY_API_KEY", "test");
  for (const fn of Object.values(mocks.publicClient)) fn.mockReset();
  mocks.walletClient.writeContract.mockReset();
  mocks.publicClient.simulateContract.mockResolvedValue({ result: true });
  mocks.publicClient.estimateContractGas.mockResolvedValue(BigInt(100_000));
  mocks.walletClient.writeContract.mockResolvedValue(TX_HASH);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("relayer config", () => {
  it("accepts a 32-byte key with or without 0x", () => {
    expect(isRelayerConfigured()).toBe(true);
    expect(relayerAddress()).toBe(TEST_ADDR);
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", `0x${TEST_KEY}`);
    expect(relayerAddress()).toBe(TEST_ADDR);
  });

  it("rejects missing or malformed keys", async () => {
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", "");
    expect(isRelayerConfigured()).toBe(false);
    expect(relayerAddress()).toBeNull();
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", "0x1234");
    expect(isRelayerConfigured()).toBe(false);
    await expect(
      simulateSafeTransaction({ chainId: 100, safeAddress: SAFE, tx, signatures: SIGS }),
    ).rejects.toMatchObject({ code: "relayer_not_configured" });
  });

  it("needs ALCHEMY_API_KEY and a supported chain", async () => {
    await expect(readSafeState({ chainId: 1, safeAddress: SAFE })).rejects.toMatchObject({
      code: "unsupported_chain",
    });
    vi.stubEnv("ALCHEMY_API_KEY", "");
    await expect(readSafeState({ chainId: 100, safeAddress: SAFE })).rejects.toMatchObject({
      code: "config",
    });
  });
});

describe("errorTxHash", () => {
  it("reads an attached hash, ignores anything else", () => {
    expect(errorTxHash(Object.assign(new SafeError("tx_reverted", "x"), { txHash: TX_HASH }))).toBe(
      TX_HASH,
    );
    expect(errorTxHash(new SafeError("tx_reverted", "x"))).toBeNull();
    expect(errorTxHash({ txHash: "0x12" })).toBeNull();
    expect(errorTxHash(null)).toBeNull();
  });
});

describe("mapSimulationError", () => {
  it("decodes Safe GS reasons into tx_reverted", () => {
    const err = mapSimulationError(revertError("GS026"));
    expect(err.code).toBe("tx_reverted");
    expect(err.message).toMatch(/^GS026: invalid owner/);
  });

  it("maps transport errors to relayer_failed", () => {
    expect(mapSimulationError(new Error("socket hang up")).code).toBe("relayer_failed");
  });
});

describe("readSafeState", () => {
  it("reports an undeployed Safe without reading it", async () => {
    mocks.publicClient.getCode.mockResolvedValue(undefined);
    await expect(readSafeState({ chainId: 100, safeAddress: SAFE })).resolves.toEqual({
      deployed: false,
      owners: [],
      threshold: 0,
      nonce: 0,
    });
    expect(mocks.publicClient.readContract).not.toHaveBeenCalled();
  });

  it("reads owners, threshold and nonce", async () => {
    mocks.publicClient.getCode.mockResolvedValue("0x6080");
    mocks.publicClient.readContract.mockImplementation(async ({ functionName }) => {
      if (functionName === "getOwners") return [TEST_ADDR.toLowerCase()];
      if (functionName === "getThreshold") return BigInt(1);
      return BigInt(4);
    });
    await expect(readSafeState({ chainId: 100, safeAddress: SAFE })).resolves.toEqual({
      deployed: true,
      owners: [TEST_ADDR],
      threshold: 1,
      nonce: 4,
    });
  });
});

describe("deploySafe", () => {
  it("returns the predicted address without sending when code already exists", async () => {
    mocks.publicClient.readContract.mockResolvedValue(SAFE_PROXY_CREATION_CODE_1_4_1);
    mocks.publicClient.getCode.mockResolvedValue("0x6080");
    const res = await deploySafe({
      chainId: 100,
      owners: [TEST_ADDR],
      threshold: 1,
      saltNonce: BigInt(1),
    });
    expect(res.txHash).toBe("0x");
    // The address the offline proof gives for the same setup.
    expect(res.address).toBe(safeAddressFor({ chainId: 100, saltNonce: BigInt(1), owners: [TEST_ADDR], threshold: 1 }));
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
  });

  it("refuses a factory that returns other proxy creation code", async () => {
    mocks.publicClient.readContract.mockResolvedValue("0x6080");
    mocks.publicClient.getCode.mockResolvedValue("0x6080");
    await expect(
      deploySafe({ chainId: 100, owners: [TEST_ADDR], threshold: 1, saltNonce: BigInt(1) }),
    ).rejects.toMatchObject({ code: "config" });
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
  });

  it("rejects an impossible threshold", async () => {
    await expect(
      deploySafe({ chainId: 100, owners: [TEST_ADDR], threshold: 2, saltNonce: BigInt(1) }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });
});

describe("execSafeTransaction", () => {
  const args = { chainId: 100, safeAddress: SAFE, tx, signatures: SIGS };

  it("returns the hash on ExecutionSuccess, with a gas buffer", async () => {
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({
      status: "success",
      logs: [executionLog("ExecutionSuccess", SAFE)],
    });
    await expect(execSafeTransaction(args)).resolves.toEqual({ txHash: TX_HASH });
    expect(mocks.walletClient.writeContract.mock.calls[0][0].gas).toBe(BigInt(120_000));
  });

  it("does not send when simulation reverts", async () => {
    mocks.publicClient.simulateContract.mockRejectedValue(revertError("GS013"));
    await expect(execSafeTransaction(args)).rejects.toMatchObject({
      code: "tx_reverted",
      message: expect.stringContaining("GS013"),
    });
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
  });

  it("treats ExecutionFailure as tx_reverted and attaches the hash", async () => {
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({
      status: "success",
      logs: [executionLog("ExecutionFailure", SAFE)],
    });
    const err = await execSafeTransaction(args).catch((e) => e);
    expect(err).toBeInstanceOf(SafeError);
    expect(err.code).toBe("tx_reverted");
    expect(err.message).toContain("inner call failed");
    expect(errorTxHash(err)).toBe(TX_HASH);
  });

  it("ignores ExecutionFailure logs from another contract", async () => {
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({
      status: "success",
      logs: [executionLog("ExecutionFailure", TEST_ADDR)],
    });
    await expect(execSafeTransaction(args)).resolves.toEqual({ txHash: TX_HASH });
  });

  it("maps a reverted receipt and a receipt timeout, both carrying the hash", async () => {
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({ status: "reverted", logs: [] });
    const reverted = await execSafeTransaction(args).catch((e) => e);
    expect(reverted.code).toBe("tx_reverted");
    expect(errorTxHash(reverted)).toBe(TX_HASH);

    mocks.publicClient.waitForTransactionReceipt.mockRejectedValue(new Error("timed out"));
    const timeout = await execSafeTransaction(args).catch((e) => e);
    expect(timeout.code).toBe("relayer_failed");
    expect(errorTxHash(timeout)).toBe(TX_HASH);
  });
});

describe("findSafeExecution", () => {
  const args = { chainId: 100, safeAddress: SAFE, safeTxHash: TX_HASH };
  const latest = BigInt(50_000_000);
  const ONE = BigInt(1);

  function rawLog(eventName: "ExecutionSuccess" | "ExecutionFailure", blockNumber: bigint) {
    return {
      address: SAFE,
      topics: encodeEventTopics({ abi: SAFE_ABI, eventName, args: { txHash: TX_HASH } }),
      data: "0x",
      blockNumber: toHex(blockNumber),
      blockHash: TX_HASH,
      transactionHash: TX_HASH,
      transactionIndex: "0x0",
      logIndex: "0x0",
      removed: false,
    };
  }

  function ranges() {
    return mocks.publicClient.request.mock.calls.map(([call]) => {
      const p = (call as { params: [{ fromBlock: Hex; toBlock: Hex; topics: unknown }] }).params[0];
      return { from: hexToBigInt(p.fromBlock), to: hexToBigInt(p.toBlock), topics: p.topics };
    });
  }

  it("walks the lookback newest-first in chunks the RPC accepts and stops at the first hit", async () => {
    mocks.publicClient.getBlockNumber.mockResolvedValue(latest);
    const hitBlock = latest - BigInt(12_000);
    mocks.publicClient.request
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([rawLog("ExecutionSuccess", hitBlock)]);

    await expect(findSafeExecution(args)).resolves.toEqual({
      txHash: TX_HASH,
      success: true,
      blockNumber: hitBlock,
    });

    const calls = ranges();
    expect(calls).toHaveLength(2);
    expect(calls[0].to).toBe(latest);
    expect(calls[1].to).toBe(calls[0].from - ONE);
    for (const c of calls) {
      expect(c.to - c.from + ONE).toBeLessThanOrEqual(EXECUTION_SCAN_CHUNK_BLOCKS);
    }
    // One call carries both events for this safeTxHash.
    const [successTopic, hashTopic] = encodeEventTopics({
      abi: SAFE_ABI,
      eventName: "ExecutionSuccess",
      args: { txHash: TX_HASH },
    });
    const [failureTopic] = encodeEventTopics({ abi: SAFE_ABI, eventName: "ExecutionFailure" });
    expect(calls[0].topics).toEqual([[successTopic, failureTopic], hashTopic]);
  });

  it("reports a reverted inner call as an unsuccessful execution", async () => {
    mocks.publicClient.getBlockNumber.mockResolvedValue(latest);
    mocks.publicClient.request.mockResolvedValueOnce([rawLog("ExecutionFailure", latest - ONE)]);

    await expect(findSafeExecution(args)).resolves.toMatchObject({ success: false, txHash: TX_HASH });
  });

  it("returns null once the whole lookback window is scanned, and never scans below block 0", async () => {
    mocks.publicClient.getBlockNumber.mockResolvedValue(latest);
    mocks.publicClient.request.mockResolvedValue([]);

    await expect(findSafeExecution(args)).resolves.toBeNull();
    const calls = ranges();
    expect(calls).toHaveLength(12); // 120 000 / 10 000
    expect(calls[0].to).toBe(latest);
    expect(calls[11].from).toBe(latest - BigInt(120_000) + ONE);

    mocks.publicClient.request.mockClear();
    mocks.publicClient.getBlockNumber.mockResolvedValue(BigInt(15_000));
    await expect(findSafeExecution(args)).resolves.toBeNull();
    const young = ranges();
    expect(young).toHaveLength(2);
    expect(young[1].from).toBe(BigInt(0));
  });

  it("looks back further on Celo, whose blocks are five times as fast", async () => {
    vi.stubEnv("ALCHEMY_API_KEY", "k");
    mocks.publicClient.getBlockNumber.mockResolvedValue(latest);
    mocks.publicClient.request.mockResolvedValue([]);
    await expect(findSafeExecution({ ...args, chainId: 42220 })).resolves.toBeNull();
    const calls = ranges();
    expect(calls).toHaveLength(30); // 300 000 / 10 000
    expect(calls[29].from).toBe(latest - BigInt(300_000) + ONE);
  });
});

describe("execSafeTransaction gas cap and broadcast hook", () => {
  const tx = buildSafeTx({ to: TEST_ADDR as Address, nonce: BigInt(0) });
  const args = { chainId: 100, safeAddress: TEST_ADDR as Address, tx, signatures: "0x" as Hex };

  beforeEach(() => {
    vi.stubEnv("SAFE_RELAYER_PRIVATE_KEY", TEST_KEY);
    vi.stubEnv("ALCHEMY_API_KEY", "k");
    mocks.publicClient.simulateContract.mockResolvedValue({ result: true });
  });

  it("refuses to attach more gas than the cap", async () => {
    mocks.publicClient.estimateContractGas.mockResolvedValue(EXEC_GAS_CAP);
    await expect(execSafeTransaction(args)).rejects.toMatchObject({
      code: "invalid_state",
      message: expect.stringContaining("above the relayer's cap"),
    });
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
  });

  it("reports the hash as soon as it is broadcast, before the receipt", async () => {
    const hash = `0x${"ab".repeat(32)}` as Hex;
    mocks.publicClient.estimateContractGas.mockResolvedValue(BigInt(100_000));
    mocks.walletClient.writeContract.mockResolvedValue(hash);
    const order: string[] = [];
    mocks.publicClient.waitForTransactionReceipt.mockImplementation(async () => {
      order.push("receipt");
      return { status: "success", logs: [] };
    });
    const onBroadcast = vi.fn(async () => {
      order.push("broadcast");
    });
    await expect(execSafeTransaction({ ...args, onBroadcast })).resolves.toEqual({ txHash: hash });
    expect(onBroadcast).toHaveBeenCalledWith(hash);
    expect(order).toEqual(["broadcast", "receipt"]);
    expect(mocks.walletClient.writeContract.mock.calls[0][0].gas).toBe(BigInt(120_000));
  });
});

describe("readSafeConfig / describeSafeConfigDrift", () => {
  const canonical = SAFE_CONTRACTS_BY_CHAIN[100]!;
  const word = (addr: string) => `0x${"0".repeat(24)}${addr.slice(2).toLowerCase()}` as Hex;

  it("reads singleton, guard, fallback handler and modules", async () => {
    vi.stubEnv("ALCHEMY_API_KEY", "k");
    mocks.publicClient.getStorageAt.mockImplementation(async ({ slot }: { slot: string }) => {
      if (slot === "0x0") return word(canonical.singleton);
      if (slot.startsWith("0x4a20")) return `0x${"0".repeat(64)}` as Hex;
      return word(canonical.fallbackHandler);
    });
    mocks.publicClient.readContract.mockResolvedValue([[], "0x0000000000000000000000000000000000000001"]);
    const config = await readSafeConfig({ chainId: 100, safeAddress: TEST_ADDR as Address });
    expect(config).toEqual({
      singleton: canonical.singleton,
      guard: "0x0000000000000000000000000000000000000000",
      fallbackHandler: canonical.fallbackHandler,
      modules: [],
    });
    expect(describeSafeConfigDrift(100, config)).toBeNull();
  });

  it("names every non-canonical piece", () => {
    const drift = describeSafeConfigDrift(100, {
      singleton: SAFE_CONTRACTS_BY_CHAIN[100]!.singleton,
      guard: "0x1111111111111111111111111111111111111111",
      fallbackHandler: SAFE_CONTRACTS_BY_CHAIN[100]!.fallbackHandler,
      modules: ["0x2222222222222222222222222222222222222222"],
    });
    expect(drift).toContain("guard 0x1111111111111111111111111111111111111111");
    expect(drift).toContain("module(s) 0x2222222222222222222222222222222222222222");
    expect(
      describeSafeConfigDrift(100, {
        singleton: "0x3333333333333333333333333333333333333333",
        guard: "0x0000000000000000000000000000000000000000",
        fallbackHandler: SAFE_CONTRACTS_BY_CHAIN[100]!.fallbackHandler,
        modules: [],
      }),
    ).toMatch(/^singleton 0x3333/);
  });
});

describe("verifyPasskeySignatureForSigner", () => {
  const args = {
    chainId: 42220,
    hash: TX_HASH,
    dynamicPart: "0xabcdef" as Hex,
    x: BigInt(1),
    y: BigInt(2),
    verifiers: BigInt(3),
  };

  it("asks the signer factory and accepts only the magic value", async () => {
    mocks.publicClient.readContract.mockResolvedValueOnce("0x1626ba7e");
    await expect(verifyPasskeySignatureForSigner(args)).resolves.toBe(true);
    expect(mocks.publicClient.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "0x1d31F259eE307358a26dFb23EB365939E8641195",
        functionName: "isValidSignatureForSigner",
        args: [TX_HASH, "0xabcdef", BigInt(1), BigInt(2), BigInt(3)],
      }),
    );
    mocks.publicClient.readContract.mockResolvedValueOnce("0xffffffff");
    await expect(verifyPasskeySignatureForSigner(args)).resolves.toBe(false);
  });

  it("is false on a revert and throws on a network failure", async () => {
    mocks.publicClient.readContract.mockRejectedValueOnce(
      new ContractFunctionRevertedError({
        abi: SAFE_ABI,
        functionName: "isValidSignatureForSigner",
        message: "execution reverted",
      }),
    );
    await expect(verifyPasskeySignatureForSigner(args)).resolves.toBe(false);
    mocks.publicClient.readContract.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(verifyPasskeySignatureForSigner(args)).rejects.toMatchObject({
      code: "relayer_failed",
    });
  });
});

describe("passkey signer contracts", () => {
  const VERIFIERS = BigInt("0x0100c2b78104907f722dabac4c69f826a522b2754de4");
  const KEY = { chainId: 100, x: BigInt(11), y: BigInt(22), verifiers: VERIFIERS };
  const ADDRESS = derivePasskeySignerAddress(KEY);
  const RUNTIME = "0x6080604052" as Hex;

  it("answers absent, match or mismatch against the simulated runtime code", async () => {
    mocks.publicClient.getCode.mockResolvedValueOnce("0x");
    expect(await passkeySignerCodeState({ ...KEY, address: ADDRESS })).toBe("absent");

    mocks.publicClient.getCode.mockResolvedValue(RUNTIME);
    mocks.publicClient.call.mockResolvedValue({ data: RUNTIME });
    expect(await passkeySignerCodeState({ ...KEY, address: ADDRESS })).toBe("match");
    // The simulation runs the init code without `to`.
    expect(mocks.publicClient.call).toHaveBeenCalledWith({ data: expect.stringMatching(/^0x610100/) });
    expect(mocks.publicClient.call.mock.calls[0]![0]).not.toHaveProperty("to");

    mocks.publicClient.call.mockResolvedValue({ data: "0x6000" });
    expect(await passkeySignerCodeState({ ...KEY, address: ADDRESS })).toBe("mismatch");
  });

  it("turns failed RPC calls into errors, never into an answer", async () => {
    mocks.publicClient.getCode.mockRejectedValue(new Error("https://gnosis-mainnet.g.alchemy.com/v2/abcdefghijkl down"));
    await expect(passkeySignerCodeState({ ...KEY, address: ADDRESS })).rejects.toMatchObject({
      code: "relayer_failed",
      message: expect.not.stringContaining("abcdefghijkl"),
    });
    await expect(hasContractCode(100, ADDRESS)).rejects.toMatchObject({ code: "relayer_failed" });

    mocks.publicClient.getCode.mockResolvedValue(RUNTIME);
    mocks.publicClient.call.mockResolvedValue({ data: undefined });
    await expect(passkeySignerCodeState({ ...KEY, address: ADDRESS })).rejects.toMatchObject({
      code: "relayer_failed",
    });
  });

  it("deploys to the derived address after the factory agrees, then checks the code", async () => {
    mocks.publicClient.getCode.mockResolvedValueOnce("0x").mockResolvedValue(RUNTIME);
    mocks.publicClient.call.mockResolvedValue({ data: RUNTIME });
    mocks.publicClient.readContract.mockResolvedValue(ADDRESS);
    mocks.walletClient.writeContract.mockResolvedValue(TX_HASH);
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({ status: "success", logs: [] });
    expect(await deployPasskeySigner(KEY)).toEqual({ address: ADDRESS, txHash: TX_HASH });
    expect(mocks.walletClient.writeContract).toHaveBeenCalledTimes(1);
  });

  it("on Celo, a relayer without CELO is relayer_no_gas; elsewhere a failed send stays relayer_failed", async () => {
    const { BaseError, InsufficientFundsError } = await import("viem");
    const celoKey = { ...KEY, chainId: 42220 };
    const noFunds = () =>
      new BaseError("Signer deployment failed", {
        cause: new InsufficientFundsError({ cause: new BaseError("insufficient funds for gas * price + value") }),
      });
    mocks.publicClient.getCode.mockResolvedValue("0x");
    mocks.publicClient.readContract.mockResolvedValue(derivePasskeySignerAddress(celoKey));
    mocks.walletClient.writeContract.mockRejectedValue(noFunds());
    await expect(deployPasskeySigner(celoKey)).rejects.toMatchObject({ code: "relayer_no_gas" });
    mocks.walletClient.writeContract.mockRejectedValue(new Error("socket hang up"));
    await expect(deployPasskeySigner(celoKey)).rejects.toMatchObject({ code: "relayer_failed" });
    mocks.publicClient.readContract.mockResolvedValue(ADDRESS);
    mocks.walletClient.writeContract.mockRejectedValue(noFunds());
    await expect(deployPasskeySigner(KEY)).rejects.toMatchObject({ code: "relayer_failed" });
  });

  it("sends nothing when the expected code is already there", async () => {
    mocks.publicClient.getCode.mockResolvedValue(RUNTIME);
    mocks.publicClient.call.mockResolvedValue({ data: RUNTIME });
    expect(await deployPasskeySigner(KEY)).toEqual({ address: ADDRESS, txHash: "0x" });
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();
  });

  it("refuses other code at the address, a disagreeing factory and a wrong result", async () => {
    mocks.publicClient.getCode.mockResolvedValue("0x6000");
    mocks.publicClient.call.mockResolvedValue({ data: RUNTIME });
    await expect(deployPasskeySigner(KEY)).rejects.toMatchObject({ code: "signer_mismatch" });

    mocks.publicClient.getCode.mockResolvedValue("0x");
    mocks.publicClient.readContract.mockResolvedValue("0x0000000000000000000000000000000000000bad");
    await expect(deployPasskeySigner(KEY)).rejects.toMatchObject({ code: "signer_mismatch" });
    expect(mocks.walletClient.writeContract).not.toHaveBeenCalled();

    mocks.publicClient.getCode.mockReset();
    mocks.publicClient.getCode.mockResolvedValueOnce("0x").mockResolvedValue("0x6000");
    mocks.publicClient.readContract.mockResolvedValue(ADDRESS);
    mocks.walletClient.writeContract.mockResolvedValue(TX_HASH);
    mocks.publicClient.waitForTransactionReceipt.mockResolvedValue({ status: "success", logs: [] });
    await expect(deployPasskeySigner(KEY)).rejects.toMatchObject({ code: "signer_mismatch", txHash: TX_HASH });
  });
});

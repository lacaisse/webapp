// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { concat, encodeFunctionData, getAddress, parseAbi, toEventSelector, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";

// The real activation builders against Celo mainnet state, by eth_call on
// forno.celo.org only: nothing is ever sent. Keys are fresh P-256 keys made
// here; the relayer is a fresh random EOA with no balance. Runs only with
// CELO_SIM=1:  CELO_SIM=1 npx vitest run services/safe/activation.sim.test.ts

const RUN = process.env.CELO_SIM === "1";

vi.mock("server-only", () => ({}));
// The app's RPC URL (Alchemy) is replaced by Celo's public node; any other
// chain is refused so the test can only read Celo.
vi.mock("viem", async (importOriginal) => {
  const real = await importOriginal<typeof import("viem")>();
  return {
    ...real,
    http: (url?: string, config?: Parameters<typeof real.http>[1]) => {
      if (!url?.includes("celo-mainnet")) throw new Error(`simulation reads Celo only, not ${url}`);
      return real.http("https://forno.celo.org", config);
    },
  };
});

process.env.ALCHEMY_API_KEY = "simulation-only";
process.env.SAFE_RELAYER_PRIVATE_KEY = generatePrivateKey();

const CELO = 42220;

type P256 = { privateKey: KeyObject; x: bigint; y: bigint; address: Address };

async function newKey(): Promise<P256> {
  const { predictPasskeySignerAddress } = await import("./relayer");
  const { passkeyVerifiersFor } = await import("./config");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = BigInt(`0x${Buffer.from(jwk.x!, "base64url").toString("hex")}`);
  const y = BigInt(`0x${Buffer.from(jwk.y!, "base64url").toString("hex")}`);
  const address = await predictPasskeySignerAddress({ chainId: CELO, x, y, verifiers: passkeyVerifiersFor(CELO) });
  return { privateKey, x, y, address };
}

/** The dynamic part a browser assertion over `hash` turns into (as passkey-webauthn.ts builds it). */
async function webauthnSign(key: P256, hash: Hex): Promise<Hex> {
  const ps = await import("./passkey-signature");
  const rpIdHash = createHash("sha256").update("example.test").digest();
  const authenticatorData = toHex(Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([0, 0, 0, 1])]));
  const fields = '"origin":"https://example.test","crossOrigin":false';
  const clientDataJSON = ps.clientDataJsonFor(ps.challengeForHash(hash), fields);
  const message = ps.webauthnSigningMessage(authenticatorData, clientDataJSON);
  const der = sign("sha256", Buffer.from(message.slice(2), "hex"), key.privateKey);
  const { r, s } = ps.derSignatureToRs(new Uint8Array(der));
  return ps.encodeWebAuthnSignature({ authenticatorData, clientDataFields: fields, r, s });
}

async function setup(foundingKeys: P256[], threshold: number) {
  const ar = await import("./activation-relayer");
  const st = await import("./safe-tx");
  const founding = {
    owners: foundingKeys.map((k) => k.address).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)).map((a) => getAddress(a)),
    threshold,
  };
  const saltNonce = st.randomSaltNonce();
  // The factory on Celo answers the pinned proxy code (read-only eth_call).
  await ar.assertProxyFactoryCode(CELO);
  const { safeAddressFor } = await import("./safe-address");
  const safeAddress = safeAddressFor({ chainId: CELO, saltNonce, owners: founding.owners, threshold });
  return { founding, saltNonce, safeAddress };
}

async function ownerUpdate(safeAddress: Address, founding: { owners: Address[]; threshold: number }, to: { owners: Address[]; threshold: number }) {
  const { ownerTransitionCalls } = await import("./activation-rule");
  const st = await import("./safe-tx");
  const batch = st.batchCall(CELO, ownerTransitionCalls({ safe: safeAddress, from: founding, to }));
  st.assertAllowedOperation(CELO, batch);
  const tx = st.buildSafeTx({ ...batch, nonce: BigInt(0) });
  return { tx, hash: st.safeTxHash({ chainId: CELO, safeAddress, tx }) };
}

async function signatures(keys: P256[], hash: Hex, wrongFor?: P256) {
  const { contractSignature } = await import("./passkey-signature");
  const { packSignatures } = await import("./safe-tx");
  const sigs = [];
  for (const k of keys) {
    const signer = wrongFor && k === wrongFor ? await newKey() : k;
    sigs.push({ owner: k.address, signature: contractSignature(k.address, await webauthnSign(signer, hash)) });
  }
  return packSignatures(sigs);
}

const keyOf = (k: P256, verifiers: bigint) => ({ address: k.address, x: k.x, y: k.y, verifiers });

const lcSort = (xs: string[]) => xs.map((x) => x.toLowerCase()).sort();

describe.skipIf(!RUN)("Celo activation, simulated on forno (eth_call only)", () => {
  it("verifyPasskeySignatureForSigner on the real factory: right and wrong signature", async () => {
    const { verifyPasskeySignatureForSigner } = await import("./relayer");
    const { passkeyVerifiersFor } = await import("./config");
    const [a, b] = [await newKey(), await newKey()];
    const hash = `0x${createHash("sha256").update("activation").digest("hex")}` as Hex;
    const v = passkeyVerifiersFor(CELO);
    const right = await verifyPasskeySignatureForSigner({ chainId: CELO, hash, dynamicPart: await webauthnSign(a, hash), x: a.x, y: a.y, verifiers: v });
    const wrongKey = await verifyPasskeySignatureForSigner({ chainId: CELO, hash, dynamicPart: await webauthnSign(b, hash), x: a.x, y: a.y, verifiers: v });
    const otherHash = await verifyPasskeySignatureForSigner({ chainId: CELO, hash: `0x${"11".repeat(32)}`, dynamicPart: await webauthnSign(a, hash), x: a.x, y: a.y, verifiers: v });
    console.info("[sim] isValidSignatureForSigner right/wrong key/other hash:", right, wrongKey, otherHash);
    expect([right, wrongKey, otherHash]).toEqual([true, false, false]);
  }, 60_000);

  for (const scenario of ["one change", "several changes"] as const) {
    it(`${scenario}: the batch gives today's signers at nonce 1; gas within the cap; no balance -> relayer_no_gas`, async () => {
      const ar = await import("./activation-relayer");
      const { passkeyVerifiersFor } = await import("./config");
      const { publicClientFor } = await import("./relayer");
      const v = passkeyVerifiersFor(CELO);
      const keys = await Promise.all(Array.from({ length: 6 }, () => newKey()));
      const foundingKeys = scenario === "one change" ? keys.slice(0, 2) : keys.slice(0, 3);
      const { founding, saltNonce, safeAddress } = await setup(foundingKeys, 2);
      const today =
        scenario === "one change"
          ? { owners: [keys[2].address, ...founding.owners], threshold: 2 }
          : { owners: [keys[3].address, keys[1].address, keys[4].address, keys[5].address], threshold: 3 };
      const { tx, hash } = await ownerUpdate(safeAddress, founding, today);
      const signers = foundingKeys.slice(0, 2);
      const batch = {
        chainId: CELO, safeAddress, founding, saltNonce, createProxy: true,
        signers: [...signers, ...keys.filter((k) => today.owners.includes(k.address))].map((k) => keyOf(k, v)),
        exec: { tx, signatures: await signatures(signers, hash) },
      };
      const end = await ar.simulateActivationBatch(batch);
      const request = ar.activationBatchRequest(batch)!;
      const gas = await publicClientFor(CELO).estimateGas({ account: (await import("./relayer")).relayerAddress()!, to: request.to, data: request.data });
      const gasPrice = await publicClientFor(CELO).getGasPrice();
      console.info(`[sim] ${scenario}: safe ${safeAddress} end`, end, `gas ${gas} (x1.2 = ${(gas * BigInt(12)) / BigInt(10)}), price ${gasPrice}, cost ${Number(gas * gasPrice) / 1e18} CELO`);
      expect(end.deployed).toBe(true);
      expect(lcSort(end.owners)).toEqual(lcSort(today.owners));
      expect(end.threshold).toBe(today.threshold);
      expect(end.nonce).toBe(1);
      expect((gas * BigInt(12)) / BigInt(10)).toBeLessThanOrEqual(ar.ACTIVATION_GAS_CAP);
      await expect(ar.prepareActivationSend(batch)).rejects.toMatchObject({ code: "relayer_no_gas" });
    }, 120_000);
  }

  it("one click: only the proxy and the signer contracts, founding set at nonce 0", async () => {
    const ar = await import("./activation-relayer");
    const { passkeyVerifiersFor } = await import("./config");
    const keys = [await newKey(), await newKey(), await newKey()];
    const { founding, saltNonce, safeAddress } = await setup(keys, 2);
    const batch = {
      chainId: CELO, safeAddress, founding, saltNonce, createProxy: true,
      signers: keys.map((k) => keyOf(k, passkeyVerifiersFor(CELO))), exec: null,
    };
    const end = await ar.simulateActivationBatch(batch);
    console.info("[sim] one click end", end);
    expect(lcSort(end.owners)).toEqual(lcSort(founding.owners));
    expect([end.threshold, end.nonce]).toEqual([2, 0]);
  }, 120_000);

  it("proxy already there (front-run): the batch without its creation succeeds; with it, everything reverts", async () => {
    const ar = await import("./activation-relayer");
    const { passkeyVerifiersFor, safeContractsFor } = await import("./config");
    const { SAFE_ABI, SAFE_PROXY_FACTORY_ABI } = await import("./abi");
    const { publicClientFor } = await import("./relayer");
    const v = passkeyVerifiersFor(CELO);
    const keys = [await newKey(), await newKey(), await newKey()];
    const { founding, saltNonce, safeAddress } = await setup(keys.slice(0, 2), 2);
    const today = { owners: [keys[2].address, ...founding.owners], threshold: 2 };
    const { tx, hash } = await ownerUpdate(safeAddress, founding, today);
    const exec = { tx, signatures: await signatures(keys.slice(0, 2), hash) };
    const base = { chainId: CELO, safeAddress, founding, saltNonce, signers: keys.map((k) => keyOf(k, v)), exec };
    const contracts = safeContractsFor(CELO);
    const frontRun = {
      target: contracts.proxyFactory,
      allowFailure: false,
      callData: encodeFunctionData({
        abi: SAFE_PROXY_FACTORY_ABI,
        functionName: "createProxyWithNonce",
        args: [contracts.singleton, ar.foundingInitializer(CELO, founding), saltNonce],
      }),
    };
    const abi = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
    const run = async (createProxy: boolean) => {
      const req = ar.activationBatchRequest({ ...base, createProxy })!;
      const { data } = await publicClientFor(CELO).call({
        to: ar.MULTICALL3,
        data: encodeFunctionData({
          abi,
          functionName: "aggregate3",
          args: [[frontRun, { target: req.to, allowFailure: true, callData: req.data },
            { target: safeAddress, allowFailure: true, callData: encodeFunctionData({ abi: SAFE_ABI, functionName: "nonce" }) }]],
        }),
      });
      const { decodeFunctionResult } = await import("viem");
      return decodeFunctionResult({ abi, functionName: "aggregate3", data: data! });
    };
    const without = await run(false);
    const withCreate = await run(true);
    console.info("[sim] front-run: batch without creation ok:", without[1].success, "nonce after", BigInt(without[2].returnData), "| with creation ok:", withCreate[1].success, "nonce after", BigInt(withCreate[2].returnData));
    expect(without[1].success).toBe(true);
    expect(BigInt(without[2].returnData)).toBe(BigInt(1));
    expect(withCreate[1].success).toBe(false);
    expect(BigInt(withCreate[2].returnData)).toBe(BigInt(0));
  }, 120_000);

  it("a wrong founder signature: the simulation refuses the whole batch", async () => {
    const ar = await import("./activation-relayer");
    const { passkeyVerifiersFor } = await import("./config");
    const keys = [await newKey(), await newKey(), await newKey()];
    const { founding, saltNonce, safeAddress } = await setup(keys.slice(0, 2), 2);
    const today = { owners: [keys[2].address, ...founding.owners], threshold: 2 };
    const { tx, hash } = await ownerUpdate(safeAddress, founding, today);
    const batch = {
      chainId: CELO, safeAddress, founding, saltNonce, createProxy: true,
      signers: keys.map((k) => keyOf(k, passkeyVerifiersFor(CELO))),
      exec: { tx, signatures: await signatures(keys.slice(0, 2), hash, keys[1]) },
    };
    const err = await ar.simulateActivationBatch(batch).catch((e) => e);
    console.info("[sim] wrong signature:", err?.code, err?.message);
    expect(err).toMatchObject({ code: "tx_reverted" });
    expect(String(err.message)).not.toMatch(/alchemy|forno|simulation-only/);
  }, 120_000);

  it("ownerCodeKind on Celo: a contract and an empty address", async () => {
    const ar = await import("./activation-relayer");
    const { safeContractsFor } = await import("./config");
    expect(await ar.ownerCodeKind(CELO, safeContractsFor(CELO).proxyFactory)).toBe("contract");
    expect(await ar.ownerCodeKind(CELO, getAddress(`0x${"7".repeat(40)}`))).toBe("none");
  }, 60_000);

  it("signersToCreate checks each address against the factory and keeps those without code", async () => {
    const ar = await import("./activation-relayer");
    const { passkeyVerifiersFor } = await import("./config");
    const k = await newKey();
    const v = passkeyVerifiersFor(CELO);
    expect(await ar.signersToCreate(CELO, [keyOf(k, v)])).toHaveLength(1);
    await expect(ar.signersToCreate(CELO, [{ ...keyOf(k, v), address: getAddress(concat(["0x", "ab".repeat(20) as Hex]) as Address) }]))
      .rejects.toMatchObject({ code: "invalid_state" });
  }, 60_000);
});

// lc3 celo-pairs: after an activation, a signer change on the account is a
// pair; its Celo side is built from Celo's owner order and nonce as they are
// after the activation, exactly as proposeOwnerChange builds it, and must run
// on the Safe the activation made. Read-only: the activation batch and then
// the pair side, in one MultiSendCallOnly eth_call, with the state read back
// through Multicall3.
describe.skipIf(!RUN)("Celo pair side after an activation (eth_call only)", () => {
  it("adding an owner: built against the post-activation state, signed by today's signers, it runs", async () => {
    const ar = await import("./activation-relayer");
    const st = await import("./safe-tx");
    const { passkeyVerifiersFor } = await import("./config");
    const { publicClientFor, relayerAddress } = await import("./relayer");
    const { checkSafeTx } = await import("./verify/check");
    const v = passkeyVerifiersFor(CELO);
    const keys = await Promise.all(Array.from({ length: 4 }, () => newKey()));
    const foundingKeys = keys.slice(0, 2);
    const { founding, saltNonce, safeAddress } = await setup(foundingKeys, 2);
    const today = { owners: [keys[2].address, ...founding.owners], threshold: 2 };
    const update = await ownerUpdate(safeAddress, founding, today);
    const activation = {
      chainId: CELO, safeAddress, founding, saltNonce, createProxy: true,
      signers: [...foundingKeys, keys[2]].map((k) => keyOf(k, v)),
      exec: { tx: update.tx, signatures: await signatures(foundingKeys, update.hash) },
    };
    // The state the pair is built against: right after the activation.
    const after = await ar.simulateActivationBatch(activation);
    expect([after.nonce, after.threshold]).toEqual([1, 2]);

    // The Celo side of "add keys[3] with threshold 2", at Celo's nonce.
    const newOwner = keys[3].address;
    const side = st.buildSafeTx({ to: safeAddress, data: st.addOwnerWithThresholdData(newOwner, BigInt(2)), nonce: BigInt(after.nonce) });
    const hash = st.safeTxHash({ chainId: CELO, safeAddress, tx: side });
    const check = checkSafeTx({
      raw: { chainId: CELO, safeAddress, to: side.to, value: "0", data: side.data, operation: 0, nonce: after.nonce },
      safeTxHash: hash,
      kind: "ADD_OWNER",
      summary: { kind: "ADD_OWNER", owner: newOwner, ownerLabel: null, threshold: 2, previousThreshold: 2 },
      ctx: { tokens: [], orders: [] },
    });
    expect(check.ok).toBe(true);
    // Signed by two of today's signers (one founder, one added by the activation).
    const sideSigs = await signatures([keys[2], keys[0]], hash);
    const calls = [
      ...ar.activationBatchCalls(activation),
      { to: safeAddress, data: ar.execTransactionData(side, sideSigs) },
    ];
    const batch = { to: (await import("./config")).multiSendCallOnlyFor(CELO), data: st.encodeMultiSendCallOnly(calls) };
    const abi = parseAbi([
      "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
      "function getOwners() view returns (address[])",
      "function getThreshold() view returns (uint256)",
      "function nonce() view returns (uint256)",
    ]);
    const { decodeFunctionResult } = await import("viem");
    const read = (functionName: "getOwners" | "getThreshold" | "nonce") => ({
      target: safeAddress, allowFailure: true, callData: encodeFunctionData({ abi, functionName }),
    });
    const { data } = await publicClientFor(CELO).call({
      account: relayerAddress()!,
      to: ar.MULTICALL3,
      data: encodeFunctionData({
        abi, functionName: "aggregate3",
        args: [[{ target: batch.to, allowFailure: true, callData: batch.data }, read("getOwners"), read("getThreshold"), read("nonce")]],
      }),
    });
    const [ran, owners, threshold, nonce] = decodeFunctionResult({ abi, functionName: "aggregate3", data: data! });
    expect(ran.success).toBe(true);
    const end = {
      owners: decodeFunctionResult({ abi, functionName: "getOwners", data: owners.returnData }) as readonly Address[],
      threshold: Number(decodeFunctionResult({ abi, functionName: "getThreshold", data: threshold.returnData })),
      nonce: Number(decodeFunctionResult({ abi, functionName: "nonce", data: nonce.returnData })),
    };
    console.info("[sim] pair side after activation: end", end);
    expect(lcSort([...end.owners])).toEqual(lcSort([...today.owners, newOwner]));
    expect([end.threshold, end.nonce]).toEqual([2, 2]);

    // The same side signed for nonce 0 (a stale build) is refused on chain.
    const stale = st.buildSafeTx({ to: safeAddress, data: side.data, nonce: BigInt(0) });
    const staleSigs = await signatures([keys[2], keys[0]], st.safeTxHash({ chainId: CELO, safeAddress, tx: stale }));
    const staleBatch = st.encodeMultiSendCallOnly([
      ...ar.activationBatchCalls(activation),
      { to: safeAddress, data: ar.execTransactionData(stale, staleSigs) },
    ]);
    await expect(
      publicClientFor(CELO).call({ account: relayerAddress()!, to: batch.to, data: staleBatch }),
    ).rejects.toThrow();
  }, 120_000);
});

// H1: what the founders can do at nonce 0 before us, and why only the log
// tells. One eth_call each on forno through Multicall3, with helper code put
// in place by a state override; nothing is sent, keys are fresh.
describe.skipIf(!RUN)("Celo address taken before us (state override, eth_call only)", () => {
  const SAFE_READS = parseAbi([
    "function getOwners() view returns (address[])",
    "function getThreshold() view returns (uint256)",
    "function nonce() view returns (uint256)",
    "function getModulesPaginated(address,uint256) view returns (address[],address)",
    "function isModuleEnabled(address) view returns (bool)",
  ]);
  const MC = parseAbi([
    "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
  ]);
  const HELPER = getAddress("0x00000000000000000000000000000000badc0de1");

  async function rig(a: { writeNonceBack: boolean }) {
    const { privateKeyToAccount } = await import("viem/accounts");
    const { keccak256, encodeAbiParameters, decodeFunctionResult } = await import("viem");
    const ar = await import("./activation-relayer");
    const st = await import("./safe-tx");
    const { ownerTransitionCalls } = await import("./activation-rule");
    const { safeContractsFor, multiSendCallOnlyFor } = await import("./config");
    const { SAFE_PROXY_FACTORY_ABI } = await import("./abi");
    const { publicClientFor } = await import("./relayer");
    const founder = privateKeyToAccount(generatePrivateKey());
    const n1 = privateKeyToAccount(generatePrivateKey()).address;
    const n2 = privateKeyToAccount(generatePrivateKey()).address;
    const c = safeContractsFor(CELO);
    const founding = { owners: [founder.address], threshold: 1 };
    const today = { owners: [n1, n2], threshold: 2 };
    const saltNonce = st.randomSaltNonce();
    await ar.assertProxyFactoryCode(CELO);
    const safe = (await import("./safe-address")).safeAddressFor({ chainId: CELO, saltNonce, owners: founding.owners, threshold: 1 });
    // modules[Multicall3] = 1 (Multicall3 is the caller inside this eth_call)
    const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [ar.MULTICALL3, BigInt(1)]));
    const helperCode = a.writeNonceBack
      ? concat(["0x6001", "0x7f", slot, "0x55", "0x5f600555", "0x00"]) // + nonce (slot 5) = 0
      : concat(["0x6001", "0x7f", slot, "0x55", "0x365f5f37", "0x5f5f365f73", multiSendCallOnlyFor(CELO), "0x5af400"]); // + run the owner change
    const ownerChange = st.encodeMultiSendCallOnly(ownerTransitionCalls({ safe, from: founding, to: today }));
    const rigged = st.buildSafeTx({ to: HELPER, value: BigInt(0), data: a.writeNonceBack ? "0x" : ownerChange, nonce: BigInt(0), operation: 1 });
    const signature = await founder.signTypedData(st.safeTxTypedData({ chainId: CELO, safeAddress: safe, tx: rigged }) as never);
    const read = (functionName: string, args: unknown[] = []) => ({
      target: safe,
      allowFailure: true,
      callData: encodeFunctionData({ abi: SAFE_READS, functionName, args } as never),
    });
    const SENTINEL = "0x0000000000000000000000000000000000000001" as Address;
    const { data } = await publicClientFor(CELO).call({
      to: ar.MULTICALL3,
      stateOverride: [{ address: HELPER, code: helperCode }],
      data: encodeFunctionData({
        abi: MC,
        functionName: "aggregate3",
        args: [[
          {
            target: c.proxyFactory,
            allowFailure: false,
            callData: encodeFunctionData({
              abi: SAFE_PROXY_FACTORY_ABI,
              functionName: "createProxyWithNonce",
              args: [c.singleton, ar.foundingInitializer(CELO, founding), saltNonce],
            }),
          },
          { target: safe, allowFailure: false, callData: ar.execTransactionData(rigged, signature) },
          read("getOwners"),
          read("getThreshold"),
          read("nonce"),
          read("getModulesPaginated", [SENTINEL, BigInt(50)]),
          read("isModuleEnabled", [ar.MULTICALL3]),
        ]],
      }),
    });
    const r = decodeFunctionResult({ abi: MC, functionName: "aggregate3", data: data! });
    const d = (i: number, functionName: string) =>
      decodeFunctionResult({ abi: SAFE_READS, functionName, data: r[i].returnData } as never) as unknown;
    const state = {
      owners: d(2, "getOwners") as Address[],
      threshold: Number(d(3, "getThreshold") as bigint),
      nonce: Number(d(4, "nonce") as bigint),
      modulesListed: (d(5, "getModulesPaginated") as [Address[], Address])[0],
      hiddenModule: d(6, "isModuleEnabled") as boolean,
    };
    // What SafeL2 1.4.1 logs for this, in order: SafeSetup at creation, then
    // SafeMultiSigTransaction (before it runs the call), additionalInfo =
    // abi.encode(nonce, msg.sender, threshold). eth_call returns no logs,
    // so they are encoded here from the same fields.
    const { encodeEventTopics } = await import("viem");
    const [setupEvent, execEvent] = ar.SAFE_L2_EVENTS;
    const txHash = keccak256("0x01");
    const logs = [
      {
        topics: encodeEventTopics({ abi: [setupEvent], eventName: "SafeSetup", args: { initiator: c.proxyFactory } }) as Hex[],
        data: encodeAbiParameters(setupEvent.inputs.slice(1), [founding.owners, BigInt(1), getAddress(`0x${"0".repeat(40)}`), c.fallbackHandler]),
        blockNumber: BigInt(1), logIndex: 0, transactionHash: txHash,
      },
      {
        topics: encodeEventTopics({ abi: [execEvent], eventName: "SafeMultiSigTransaction" }) as Hex[],
        data: encodeAbiParameters(execEvent.inputs, [
          rigged.to, rigged.value, rigged.data, rigged.operation, rigged.safeTxGas, rigged.baseGas, rigged.gasPrice,
          rigged.gasToken, rigged.refundReceiver, signature,
          encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [BigInt(0), ar.MULTICALL3, BigInt(1)]),
        ]),
        blockNumber: BigInt(2), logIndex: 0, transactionHash: keccak256("0x02"),
      },
    ];
    const ours = await ownerUpdate(safe, founding, today);
    return { state, founding, today, logs, ours: ours.tx, rigged, ar };
  }

  it("hidden module, owners = today at nonce 1: the state looks done, the log says taken", async () => {
    const { state, today, logs, ours, rigged, ar } = await rig({ writeNonceBack: false });
    expect(state.hiddenModule).toBe(true);
    expect(state.modulesListed).toEqual([]);
    expect(state.nonce).toBe(1);
    expect(state.threshold).toBe(2);
    expect(state.owners.map((o) => o.toLowerCase()).sort()).toEqual(today.owners.map((o) => o.toLowerCase()).sort());
    expect(ar.classifyCeloHistory({ logs, intended: ours })).toMatchObject({ kind: "taken" });
    expect(ar.classifyCeloHistory({ logs, intended: null })).toMatchObject({ kind: "taken" });
    // the same owner-change calldata as our update, only sent to the helper:
    // every field counts, not the data alone
    expect(rigged.data).toBe(ours.data);
    expect(rigged.to).not.toBe(ours.to);
    // without the founders' transaction the history is fresh
    expect(ar.classifyCeloHistory({ logs: logs.slice(0, 1), intended: ours })).toEqual({ kind: "fresh" });
  }, 60_000);

  it("hidden module, nonce written back to 0, owners = founding: the state looks fresh, the log says taken", async () => {
    const { state, founding, logs, ours, ar } = await rig({ writeNonceBack: true });
    expect(state.hiddenModule).toBe(true);
    expect(state.modulesListed).toEqual([]);
    expect(state).toMatchObject({ nonce: 0, threshold: 1, owners: founding.owners });
    expect(ar.classifyCeloHistory({ logs, intended: ours })).toMatchObject({ kind: "taken" });
    expect(ar.classifyCeloHistory({ logs, intended: null })).toMatchObject({ kind: "taken" });
  }, 60_000);

  // Fixed blocks only, so these do not age: forno keeps the archive state.
  const PROOF_BLOCK = BigInt(85564559);
  const REAL = [
    { address: "0xb34bacf9662a2ac2b7874a66e22d8b0ecb5dfe33", owners: ["0x0C5ab028280E4E9a238e50A8B6659aEc5A032A6b", "0x73a8766b4aA24d9254230731A409A2f256b3e0E4", "0xd9Db449aa2aa6d5815702D48b952b0E9c18BC51D"], threshold: 3, expected: "fresh" },
    { address: "0x0fb897f2d90a3b9db7630c42ccf877bd13511870", owners: ["0x891214fB2aA8C9453C699fc9509EEfF9E4Fa78DD", "0xa2F6a6AAEF18aA7cAB8E9D7493d96310B4FF3Db7", "0x5905F05C13E6B39d1374736F1d3dD3272483b9cf"], threshold: 2, expected: "fresh" },
    { address: "0x8e6eb97a4a2318346508b1eed4c9e73716f47c34", owners: ["0xF3Ad97364bcCC3eA0582Ede58C363888f8C4ec85", "0xe124a98F01A724A027CB10cd4466d8Cc3E2B4520", "0x1D44ef93B1EF7b02bA26d4c12569616C90d69266"], threshold: 2, expected: "fresh" },
    { address: "0xac3092b8470ba8e8a97147911bdd1d1ea7f9cca7", owners: ["0x0DB254712f61ceE38aC57A24E398c75de354AEe4"], threshold: 1, expected: "used" },
    { address: "0x63887d89b21fd25a341d77f818e2682011c28eb3", owners: ["0x0DB254712f61ceE38aC57A24E398c75de354AEe4"], threshold: 1, expected: "used" },
  ] as const;

  it("storage proof on real Celo Safes at a fixed block: unused ones fresh, used ones not, no code absent", async () => {
    const ar = await import("./activation-relayer");
    for (const x of REAL) {
      const got = await ar.proveFoundingStorage({
        chainId: CELO,
        address: getAddress(x.address),
        founding: { owners: x.owners.map((o) => getAddress(o)), threshold: x.threshold },
        blockNumber: PROOF_BLOCK,
      });
      expect([x.address, got]).toEqual([x.address, x.expected]);
    }
    // the first unused one before it existed
    const [first] = REAL;
    expect(await ar.proveFoundingStorage({
      chainId: CELO, address: getAddress(first.address), founding: { owners: first.owners.map((o) => getAddress(o)), threshold: 3 }, blockNumber: BigInt(85000000),
    })).toBe("absent");
  }, 120_000);

  it("a never-used address on real Celo is absent, whichever code hash the node gives for a missing account", async () => {
    // Geth-style backends answer an all-zero codeHash for a missing account,
    // others keccak(""): forno is load balanced, so ask several times.
    const ar = await import("./activation-relayer");
    const { publicClientFor } = await import("./relayer");
    const { privateKeyToAddress } = await import("viem/accounts");
    const address = privateKeyToAddress(generatePrivateKey());
    const founding = { owners: [getAddress("0x0DB254712f61ceE38aC57A24E398c75de354AEe4")], threshold: 1 };
    const head = (await ar.headBlock(CELO)) - BigInt(100);
    const pause = () => new Promise((r) => setTimeout(r, 2000));
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const blockNumber = head - BigInt(i * 10);
      // A public node sometimes answers eth_getProof with an internal error
      // ("unavailable"): asked again after a pause.
      let got = "unavailable";
      for (let attempt = 0; attempt < 5 && got === "unavailable"; attempt++) {
        if (attempt > 0) await pause();
        try {
          const raw = await publicClientFor(CELO).getProof({ address, storageKeys: [], blockNumber });
          seen.add(raw.codeHash.toLowerCase());
        } catch {
          continue;
        }
        got = await ar.proveFoundingStorage({ chainId: CELO, address, founding, blockNumber });
      }
      expect([blockNumber, got]).toEqual([blockNumber, "absent"]);
    }
    // Only the two known answers for a missing account were seen.
    const { EMPTY_CODE_HASH } = await import("./storage-root");
    expect(seen.size).toBeGreaterThan(0);
    for (const h of seen) expect([EMPTY_CODE_HASH, `0x${"0".repeat(64)}`]).toContain(h);
  }, 120_000);

  it("reads a real Safe's log history over a fixed range from its creation (split to the node's range limit)", async () => {
    const ar = await import("./activation-relayer");
    const safe = getAddress("0xb34bacf9662a2ac2b7874a66e22d8b0ecb5dfe33"); // created at block 85122941, unused
    const logs = await ar.readSafeHistory(CELO, safe, { toBlock: BigInt(85122941 + 12000) }); // > 5000 blocks: split
    expect(logs.length).toBeGreaterThan(0);
    const sorted = [...logs].sort((x, y) => (x.blockNumber! < y.blockNumber! ? -1 : x.blockNumber! > y.blockNumber! ? 1 : x.logIndex! - y.logIndex!));
    expect(sorted[0].topics[0]).toBe(toEventSelector(ar.SAFE_L2_EVENTS[0]));
    expect(sorted[0].blockNumber).toBe(BigInt(85122941));
    expect(ar.classifyCeloHistory({ logs, intended: null })).toEqual({ kind: "fresh" });
  }, 120_000);
});

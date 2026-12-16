// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { concat, encodeFunctionData, getAddress, parseAbi, toHex, type Address, type Hex } from "viem";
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
  const code = await ar.proxyCreationCode(CELO);
  const safeAddress = ar.predictFoundingAddress({ chainId: CELO, founding, saltNonce, proxyCreationCode: code });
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

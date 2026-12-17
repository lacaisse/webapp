// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKeyPairSync } from "node:crypto";
import { createPublicClient, http, keccak256, size, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GNOSIS_CHAIN_ID, passkeyVerifiersFor } from "@/services/safe/config";
import {
  PASSKEY_SIGNER_FACTORY_BUILDS,
  derivePasskeySignerAddress,
  passkeySignerFactoryFor,
  passkeySignerInitCode,
} from "@/services/safe/signer-address";

vi.mock("server-only", () => ({}));
vi.mock("@/services/db/prisma", () => ({ prisma: {} }));

const VERIFIERS = passkeyVerifiersFor(GNOSIS_CHAIN_ID);

describe("derivePasskeySignerAddress", () => {
  it("pins the proxy creation code of the v0.2.1 factory", () => {
    const build = PASSKEY_SIGNER_FACTORY_BUILDS["0x1d31f259ee307358a26dfb23eb365939e8641195"]!;
    expect(size(build.proxyCreationCode)).toBe(437);
    expect(keccak256(build.proxyCreationCode)).toBe(
      "0x0d5fd9a924d7d85f619f05d25772216efaf637e818a5ac0dfea06c4373eabbcc",
    );
    expect(build.singleton).toBe("0x4E27b51350e6c2083EE19011120F50DAfEc5CA50");
  });

  it("takes the factory from the chain config", () => {
    expect(passkeySignerFactoryFor(GNOSIS_CHAIN_ID).factory).toBe(
      "0x1d31F259eE307358a26dFb23EB365939E8641195",
    );
  });

  it("gives the factory's getSigner answers (read on Gnosis)", () => {
    expect(VERIFIERS).toBe(BigInt("0x0100c2b78104907f722dabac4c69f826a522b2754de4"));
    expect(
      derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, x: BigInt(11), y: BigInt(22), verifiers: VERIFIERS }),
    ).toBe("0xABa7224aC8D694E01162eE89625233EB77556a03");
    expect(
      derivePasskeySignerAddress({
        chainId: GNOSIS_CHAIN_ID,
        x: BigInt(987654321),
        y: BigInt(5),
        verifiers: VERIFIERS,
      }),
    ).toBe("0x13220cc66698848d13A080f0cF6326d81E75E111");
  });

  it("changes with every input", () => {
    const base = { chainId: GNOSIS_CHAIN_ID, x: BigInt(11), y: BigInt(22), verifiers: VERIFIERS };
    const a = derivePasskeySignerAddress(base);
    expect(derivePasskeySignerAddress({ ...base, y: BigInt(23) })).not.toBe(a);
    expect(derivePasskeySignerAddress({ ...base, verifiers: VERIFIERS + BigInt(1) })).not.toBe(a);
  });

  it("refuses unknown chains and out-of-range inputs", () => {
    expect(() =>
      derivePasskeySignerAddress({ chainId: 1, x: BigInt(1), y: BigInt(2), verifiers: VERIFIERS }),
    ).toThrow(/chain 1/);
    expect(() =>
      passkeySignerInitCode({
        chainId: GNOSIS_CHAIN_ID,
        x: BigInt(1) << BigInt(256),
        y: BigInt(2),
        verifiers: VERIFIERS,
      }),
    ).toThrow(/out of range/);
    expect(() =>
      passkeySignerInitCode({
        chainId: GNOSIS_CHAIN_ID,
        x: BigInt(1),
        y: BigInt(2),
        verifiers: BigInt(1) << BigInt(176),
      }),
    ).toThrow(/out of range/);
  });
});

// Against a local fork of Gnosis (anvil --fork-url … --chain-id 100), never
// the live chain: SIGNER_FORK_RPC_URL=http://127.0.0.1:<port> npx vitest run
// services/safe/signer-address.test.ts. A throwaway relayer key is funded
// with anvil_setBalance.
const FORK = process.env.SIGNER_FORK_RPC_URL?.trim();

describe.runIf(!!FORK)("passkey signer on a Gnosis fork", () => {
  const RELAYER_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
  const RELAYER_ADDRESS = privateKeyToAccount(RELAYER_KEY).address;
  const saved: Record<string, string | undefined> = {};
  let rpc: (method: string, params: unknown[]) => Promise<unknown>;

  function throwawayKey(): { x: bigint; y: bigint; xHex: Hex; yHex: Hex } {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const xHex = `0x${Buffer.from(jwk.x!, "base64url").toString("hex")}` as Hex;
    const yHex = `0x${Buffer.from(jwk.y!, "base64url").toString("hex")}` as Hex;
    return { x: BigInt(xHex), y: BigInt(yHex), xHex, yHex };
  }

  beforeAll(async () => {
    for (const k of ["LOCAL_CHAIN_RPC_URL", "LOCAL_CHAIN_ID", "SAFE_RELAYER_PRIVATE_KEY"]) saved[k] = process.env[k];
    process.env.LOCAL_CHAIN_RPC_URL = FORK;
    delete process.env.LOCAL_CHAIN_ID;
    process.env.SAFE_RELAYER_PRIVATE_KEY = RELAYER_KEY;
    const client = createPublicClient({ transport: http(FORK) });
    rpc = (method, params) => client.request({ method: method as never, params: params as never });
    expect(await client.getChainId()).toBe(GNOSIS_CHAIN_ID);
    await rpc("anvil_setBalance", [RELAYER_ADDRESS, "0x8ac7230489e80000"]);
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("derives, deploys and compares a throwaway key, and refuses tampered rows", async () => {
    const relayer = await import("@/services/safe/relayer");
    const signers = await import("@/services/safe/passkey-signers");
    const key = throwawayKey();
    const derived = derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, ...key, verifiers: VERIFIERS });

    const row = {
      id: "row1",
      fundId: "fund1",
      userId: "user1",
      address: derived,
      credentialId: "cred",
      publicKeyX: key.xHex,
      publicKeyY: key.yHex,
      verifiers: `0x${VERIFIERS.toString(16).padStart(44, "0")}` as Hex,
      counter: 0,
      backupEligible: false,
      backupState: false,
      transports: null,
      deployedAt: null,
      replacedAt: null,
      rpId: null,
      createdAt: new Date(),
    };
    expect(await signers.checkPasskeySigner(row, GNOSIS_CHAIN_ID)).toEqual({
      ok: true,
      address: derived,
      deployed: false,
    });

    const deployed = await relayer.deployPasskeySigner({ chainId: GNOSIS_CHAIN_ID, ...key, verifiers: VERIFIERS });
    expect(deployed.address).toBe(derived);
    expect(deployed.txHash).not.toBe("0x");
    expect(await signers.checkPasskeySigner(row, GNOSIS_CHAIN_ID)).toEqual({
      ok: true,
      address: derived,
      deployed: true,
    });
    // Second call: already there, nothing sent.
    expect(
      (await relayer.deployPasskeySigner({ chainId: GNOSIS_CHAIN_ID, ...key, verifiers: VERIFIERS })).txHash,
    ).toBe("0x");

    // Tampered rows.
    const other = throwawayKey();
    const swappedKey = { ...row, publicKeyY: other.yHex };
    expect(await signers.checkPasskeySigner(swappedKey, GNOSIS_CHAIN_ID)).toEqual({ ok: false, reason: "address" });
    const wrongAddress = {
      ...row,
      address: derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, ...other, verifiers: VERIFIERS }),
    };
    expect(await signers.checkPasskeySigner(wrongAddress, GNOSIS_CHAIN_ID)).toEqual({ ok: false, reason: "address" });
    const wrongVerifiers = { ...row, verifiers: "0x01" as Hex };
    expect(await signers.checkPasskeySigner(wrongVerifiers, GNOSIS_CHAIN_ID)).toEqual({
      ok: false,
      reason: "verifiers",
    });
    await expect(signers.ensurePasskeySignerDeployed(swappedKey, GNOSIS_CHAIN_ID)).rejects.toMatchObject({
      code: "signer_mismatch",
    });

    // Foreign code at a key's derived address.
    const planted = throwawayKey();
    const plantedAddress = derivePasskeySignerAddress({ chainId: GNOSIS_CHAIN_ID, ...planted, verifiers: VERIFIERS });
    await rpc("anvil_setCode", [plantedAddress, "0x6000"]);
    const plantedRow = { ...row, address: plantedAddress, publicKeyX: planted.xHex, publicKeyY: planted.yHex };
    expect(await signers.checkPasskeySigner(plantedRow, GNOSIS_CHAIN_ID)).toEqual({ ok: false, reason: "code" });
    await expect(
      relayer.deployPasskeySigner({ chainId: GNOSIS_CHAIN_ID, ...planted, verifiers: VERIFIERS }),
    ).rejects.toMatchObject({ code: "signer_mismatch" });
  }, 60_000);
});

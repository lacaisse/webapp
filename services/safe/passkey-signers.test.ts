// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const update = vi.hoisted(() => vi.fn());
vi.mock("@/services/db/prisma", () => ({ prisma: { fundPasskeySigner: { update } } }));

const relayer = vi.hoisted(() => ({
  isRelayerConfigured: vi.fn(() => true),
  hasContractCode: vi.fn(),
  deployPasskeySigner: vi.fn(),
}));
vi.mock("@/services/safe/relayer", () => relayer);

import { ensurePasskeySignerDeployed } from "./passkey-signers";

const ADDRESS = "0x1111111111111111111111111111111111111111";
const HASH = `0x${"11".repeat(32)}`;
const row = (deployedAt: Date | null) =>
  ({
    id: "pk",
    address: ADDRESS,
    publicKeyX: "0x01",
    publicKeyY: "0x02",
    verifiers: "0x03",
    deployedAt,
  }) as unknown as Parameters<typeof ensurePasskeySignerDeployed>[0];

beforeEach(() => {
  vi.clearAllMocks();
  relayer.deployPasskeySigner.mockResolvedValue({ address: ADDRESS, txHash: HASH });
});

describe("ensurePasskeySignerDeployed on Celo", () => {
  it.each([null, new Date()])("deploys a missing signer without touching the row (%s)", async (at) => {
    relayer.hasContractCode.mockResolvedValue(false);
    const input = row(at);
    await expect(ensurePasskeySignerDeployed(input, 42220)).resolves.toBe(input);
    expect(relayer.deployPasskeySigner).toHaveBeenCalledWith(expect.objectContaining({ chainId: 42220 }));
    expect(update).not.toHaveBeenCalled();
  });

  it("sends nothing when the signer already has code", async () => {
    relayer.hasContractCode.mockResolvedValue(true);
    await ensurePasskeySignerDeployed(row(null), 42220);
    expect(relayer.hasContractCode).toHaveBeenCalledWith(42220, ADDRESS);
    expect(relayer.deployPasskeySigner).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

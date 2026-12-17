// SPDX-License-Identifier: AGPL-3.0-or-later

import { chainName } from "@/components/safe-signing/amounts";
import type { QuorumRisk } from "@/services/safe/passkey-signers";

// The key page's pure parts (model.test.ts).

/** What the page gets from the server: KeyRegistrationContext without the fund's name. */
export type KeyPageContext = {
  fundId: string;
  fundDomain: string;
  host: string; // the signing host, the rpID of a key made here
  activeKey: {
    address: string;
    rpId: string;
    usableHere: boolean;
    deployed: boolean;
    createdAt: string;
  } | null;
  backUrl: string;
};

/**
 * The state of the user's key here:
 * - none: register a first key
 * - current: made for this host, replace only after a loss
 * - oldAddress: made for another address whose keys still sign here
 *   (the app's domain); replacing it is recommended
 * - elsewhere: cannot sign here at all, replace it
 */
export type KeyStatus = "none" | "current" | "oldAddress" | "elsewhere";

export function keyStatus(ctx: Pick<KeyPageContext, "host" | "activeKey">): KeyStatus {
  const k = ctx.activeKey;
  if (!k) return "none";
  if (!k.usableHere) return "elsewhere";
  return k.rpId.toLowerCase() === ctx.host.toLowerCase() ? "current" : "oldAddress";
}

export type ShownRisk = { key: string; address: string; network: string | null; usable: number; threshold: number };

/**
 * Risks as shown here: the Safe's address instead of its (typed) name, and
 * its network (a Celo account has the Gnosis Safe's address).
 */
export function shownRisks(risks: QuorumRisk[]): ShownRisk[] {
  return risks.map((r) => ({
    key: r.safeId,
    address: r.address ?? "",
    network: r.chainId !== undefined ? chainName(r.chainId) : null,
    usable: r.usableAfter,
    threshold: r.threshold,
  }));
}

/**
 * Why a key is replaced: "move" = the current key still works here and is
 * swapped for one made for this address (it can sign its own swap); "lost"
 * = the current key is lost, no longer trusted, or cannot sign here.
 */
export type ReplaceMode = "move" | "lost";

/** The ways offered for a status, the first being the default. */
export function replaceModes(status: KeyStatus): ReplaceMode[] {
  if (status === "none") return [];
  if (status === "oldAddress") return ["move", "lost"];
  return ["lost"];
}

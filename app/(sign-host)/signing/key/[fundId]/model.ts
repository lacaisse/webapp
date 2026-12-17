// SPDX-License-Identifier: AGPL-3.0-or-later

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

/** Risks as shown here: the Safe's address instead of its (typed) name. */
export function shownRisks(risks: QuorumRisk[]): { key: string; address: string; usable: number; threshold: number }[] {
  return risks.map((r) => ({ key: r.safeId, address: r.address ?? "", usable: r.usableAfter, threshold: r.threshold }));
}

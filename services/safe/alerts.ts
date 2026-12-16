// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Safe activity notices to the fund's staff (Email rows of type SAFE_ALERT).
// notifySafe never throws and schedules its work with after(), so a caller
// can fire it from any write path.
//
// Interface fixed by plan lc2 (stage 0). Body: worker alerts.

import type { Address } from "@/services/safe/types";

export type SafeAlert = { fundId: string; safeId?: string; actorUserId?: string } & (
  | { event: "safe_created" }
  | { event: "proposed" | "signed" | "executed"; transactionId: string }
  | { event: "owners_changed"; owners: Address[]; threshold: number; source: "app" | "sync"; ref: string }
  | { event: "key_registered" | "key_replaced"; signerId: string }
  | { event: "config_drift"; warning: string }
);

export function notifySafe(a: SafeAlert): void {
  void a; // not wired yet: sends nothing
}

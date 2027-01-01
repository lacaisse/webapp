// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

import { prisma } from "@/services/db/prisma";
import { parseHexKey } from "@/scripts/lib/app-cred-rotation";
import {
  applyRotation,
  RotationConflictError,
  scanRotation,
  type RotationKeys,
} from "@/scripts/lib/app-cred-rotation-db";

import { appCredKeyRoles, type AppCredKeyName, type KeyRolesProblem } from "./key-roles";

// One step of the APP_CRED_KEY re-encryption, for the maintenance route the
// self-hosted platform's rotation recipe calls until `done`
// (app/api/maintenance/reencrypt-app-cred). Same logic as
// `scripts/rotate-app-cred-key.ts --apply` (scripts/lib/app-cred-rotation*),
// in bounded batches:
//
//   - every encrypted cell is read and tried with APP_CRED_KEY first (cheap,
//     tens of rows today); the ones that only open with
//     APP_CRED_KEY_PREVIOUS are re-encrypted with the current key (same
//     envelope version and binding) and read back;
//   - at most `batchSize` of them are written, in one transaction, each
//     update conditioned on the cell still holding what was read;
//   - `remaining` is what is left after this batch; `done` = nothing left.
//
// Idempotent: a call after `done` scans, finds every cell current and writes
// nothing. Without APP_CRED_KEY_PREVIOUS (or with the same key twice) a cell
// that APP_CRED_KEY does not open cannot be migrated: it counts as failed.
// A Safe address seal that matches neither key is left untouched and counted
// in `skippedSeals` (logged by row id); it does not stop the run.
//
// The direction follows the key roles (./key-roles.ts): cells move to the
// primary key. With `APP_CRED_KEY_PRIMARY=previous` that is
// APP_CRED_KEY_PREVIOUS, and "current" / "previous" above swap. A roles
// problem counts as misconfigured: nothing is read or written.

export const REENCRYPT_BATCH_SIZE = 50;

export type ReencryptStep =
  | { kind: "ok"; done: boolean; reencrypted: number; remaining: number; skippedSeals: number }
  // Some cell opens with neither key: nothing is written until that is fixed.
  | { kind: "failed"; remaining: number; failed: number }
  // A cell changed between the read and the write: the batch rolled back.
  | { kind: "conflict"; remaining: number }
  // A key is missing or malformed, or APP_CRED_KEY_PRIMARY does not apply.
  | { kind: "misconfigured" };

export type ReencryptStatus = {
  /** The variable whose key cells are moved to. */
  target: AppCredKeyName;
  promoted: boolean;
  /** When set, nothing was read and the counts are all 0. */
  problem: KeyRolesProblem | "keys";
  /** Cells and seals that open with the target key. */
  onTarget: number;
  /** Cells and seals that still open only with the other key. */
  remaining: number;
  /** Cells neither key opens. */
  failed: number;
  /** Safe address seals neither key made. */
  skippedSeals: number;
};

/** The two keys in their roles. Throws (naming the variable) on a bad key. */
function rotationKeys(primary: AppCredKeyName, secondary: AppCredKeyName): RotationKeys {
  const current = parseHexKey(primary, process.env[primary]);
  const other = process.env[secondary];
  return { current, previous: other ? parseHexKey(secondary, other) : current };
}

/** Counts only: what `reencryptStep` would find. Writes nothing. */
export async function reencryptStatus(): Promise<ReencryptStatus> {
  const { primary, secondary, promoted, problem } = appCredKeyRoles();
  const none = { target: primary, promoted, onTarget: 0, remaining: 0, failed: 0, skippedSeals: 0 };
  if (problem) return { ...none, problem };
  let keys: RotationKeys;
  try {
    keys = rotationKeys(primary, secondary);
  } catch {
    return { ...none, problem: "keys" };
  }

  const scan = await scanRotation(prisma, keys);
  let onTarget = 0;
  for (const c of scan.counts.values()) onTarget += c.current;
  return {
    target: primary,
    promoted,
    problem: null,
    onTarget,
    remaining: scan.planned.length,
    failed: scan.failures.length,
    skippedSeals: scan.skippedSeals.length,
  };
}

export async function reencryptStep(
  batchSize = REENCRYPT_BATCH_SIZE,
): Promise<ReencryptStep> {
  const { primary, secondary, problem } = appCredKeyRoles();
  if (problem) {
    console.error(`[reencrypt] APP_CRED_KEY_PRIMARY does not apply: ${problem}`);
    return { kind: "misconfigured" };
  }
  let keys: RotationKeys;
  try {
    keys = rotationKeys(primary, secondary);
  } catch (e) {
    console.error("[reencrypt]", (e as Error).message);
    return { kind: "misconfigured" };
  }

  const scan = await scanRotation(prisma, keys);
  for (const f of scan.skippedSeals) {
    // Row id only, never the seal.
    console.warn(`[reencrypt] ${f.table}.${f.column} id=${f.id}: matches neither key, left untouched`);
  }
  if (scan.failures.length > 0) {
    // Row ids only, never contents.
    for (const f of scan.failures) {
      console.error(`[reencrypt] ${f.table}.${f.column} id=${f.id}: ${f.reason}`);
    }
    return {
      kind: "failed",
      remaining: scan.planned.length,
      failed: scan.failures.length,
    };
  }

  const batch = scan.planned.slice(0, batchSize);
  try {
    await applyRotation(prisma, batch);
  } catch (e) {
    if (e instanceof RotationConflictError) {
      console.warn("[reencrypt]", e.message);
      return { kind: "conflict", remaining: scan.planned.length };
    }
    throw e;
  }
  const remaining = scan.planned.length - batch.length;
  if (batch.length > 0) {
    console.log(`[reencrypt] re-encrypted ${batch.length} cell(s), ${remaining} remaining`);
  }
  return {
    kind: "ok",
    done: remaining === 0,
    reencrypted: batch.length,
    remaining,
    skippedSeals: scan.skippedSeals.length,
  };
}

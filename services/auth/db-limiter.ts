// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";

// Fixed-window attempt limiter in Postgres (table AuthAttempt), shared by
// every instance. The key is stored as its sha256, never as given.
//
// Interface fixed by plan lc2 (stage 0). Bodies: worker auth-core.

/** Counts one attempt for `key`; true = over the limit (`max` per `windowMs`). */
export async function hitLimit(key: string, max: number, windowMs: number): Promise<boolean> {
  void key;
  void max;
  void windowMs;
  throw new Error("hitLimit: not implemented yet");
}

export async function clearLimit(key: string): Promise<void> {
  void key;
  throw new Error("clearLimit: not implemented yet");
}

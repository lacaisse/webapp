// SPDX-License-Identifier: AGPL-3.0-or-later
import "server-only";
import { randomInt } from "node:crypto";

import { WAIVER_CODE_ALPHABET, WAIVER_CODE_LENGTH } from "./waiver-codes";

// Minting a waiver code (waiver-admin-actions.ts). Kept apart from the pure
// helpers in waiver-codes.ts, which client forms import: node:crypto there
// pulled a crypto polyfill into the browser bundle.

export function generateWaiverCode(): string {
  let out = "";
  for (let i = 0; i < WAIVER_CODE_LENGTH; i++) {
    out += WAIVER_CODE_ALPHABET[randomInt(WAIVER_CODE_ALPHABET.length)];
  }
  return out;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import dynamic from "next/dynamic";

// The signing dialog decodes and hashes in the browser (viem): loaded only
// when a page opens it, so it stays out of the first load.
export const LazySignTxDialog = dynamic(
  () => import("./sign-tx-dialog").then((m) => m.SignTxDialog),
  { ssr: false },
);

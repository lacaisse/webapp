// SPDX-License-Identifier: AGPL-3.0-or-later
"use client";

import { useEffect, useRef } from "react";

import { STATE_HEADING_ID } from "./state-panel";

/**
 * Moves keyboard and screen reader focus to the state's heading whenever
 * `key` changes (not on the first render: the page's own load keeps the
 * browser's default focus).
 */
export function useFocusOnChange(key: string) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    document.getElementById(STATE_HEADING_ID)?.focus();
  }, [key]);
}

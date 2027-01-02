// SPDX-License-Identifier: AGPL-3.0-or-later

// Characters a display name may not hold outside a quoted string (RFC 5322 "specials").
const SPECIALS = /[()<>[\]:;@\\,."]/;

/**
 * A From value, `Name <address>`, with the name quoted when it needs to be, so
 * that a fund name like `Zinne, Brussels` is read as one name. Without a
 * visible name it is the bare address.
 */
export function formatSender(name: string, address: string): string {
  // A header value is one line without control characters.
  const line = name.replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!line) return address;
  const display = SPECIALS.test(line)
    ? `"${line.replace(/["\\]/g, "\\$&")}"`
    : line;
  return `${display} <${address}>`;
}

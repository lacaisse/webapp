// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// The check runs in the browser too: everything types.ts loads at runtime
// (type-only imports aside) must be free of server-only code, Node built-ins
// and packages other than viem.

const ROOT = path.resolve(__dirname, "../../..");
const ALLOWED_PACKAGES = new Set(["viem"]);

function resolve(from: string, spec: string): string {
  const base = spec.startsWith("@/") ? path.join(ROOT, spec.slice(2)) : path.resolve(path.dirname(from), spec);
  for (const f of [`${base}.ts`, `${base}.tsx`, base, path.join(base, "index.ts")]) {
    if (existsSync(f) && statSync(f).isFile()) return f;
  }
  throw new Error(`Cannot resolve ${spec} from ${from}`);
}

function runtimeImports(file: string): string[] {
  const src = readFileSync(file, "utf8");
  const specs: string[] = [];
  const re = /^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+"([^"]+)"|^\s*import\s+"([^"]+)"/gm;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m[5]) {
      specs.push(m[5]);
      continue;
    }
    if (m[2]) continue; // import type / export type
    const clause = m[3];
    // `import { type A, type B } from` is type-only too.
    const names = /^\{([^}]*)\}$/.exec(clause.trim());
    if (names && names[1].split(",").every((n) => !n.trim() || n.trim().startsWith("type "))) continue;
    specs.push(m[4]);
  }
  return specs;
}

describe("services/safe/verify is isomorphic", () => {
  it("types.ts loads only viem and browser-safe modules", () => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const queue = [path.join(__dirname, "types.ts")];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of runtimeImports(file)) {
        if (spec.startsWith(".") || spec.startsWith("@/")) queue.push(resolve(file, spec));
        else packages.add(spec.split("/")[0]);
      }
    }
    expect([...packages].filter((p) => !ALLOWED_PACKAGES.has(p))).toEqual([]);
    expect([...seen].map((f) => path.relative(ROOT, f)).filter((f) => f.endsWith("context.ts"))).toEqual([]);
    expect(seen.size).toBeGreaterThan(3);
  });
});

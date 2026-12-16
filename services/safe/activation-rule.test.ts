// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  decodeFunctionData,
  getAddress,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
} from "viem";
import { describe, expect, it } from "vitest";

import { SAFE_ABI } from "@/services/safe/abi";
import {
  activationPhase,
  findFoundingSet,
  founderState,
  ownerTransitionCalls,
  sameOwnerSet,
  type FounderState,
  type OwnerSet,
} from "@/services/safe/activation-rule";
import {
  SENTINEL_OWNERS,
  addOwnerWithThresholdData,
  changeThresholdData,
  predictSafeAddress,
  removeOwnerData,
  safeSetupData,
  swapOwnerData,
  type SafeCall,
} from "@/services/safe/safe-tx";

const addr = (i: number): Address => getAddress(`0x${keccak256(toHex(i)).slice(-40)}`);
const SAFE = addr(1000);
const [A, B, C, D, E] = [1, 2, 3, 4, 5].map(addr);

const ascending = (owners: Address[]) =>
  [...owners].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : 1));

// ---------------------------------------------------------------------------
// A model of Safe 1.4.1's OwnerManager: the owners linked list, its revert
// rules (GS201 to GS205), fed with the decoded calldata only.
// ---------------------------------------------------------------------------

class SafeModel {
  private next = new Map<Address, Address>();
  private count: number;
  threshold: number;

  constructor(
    readonly address: Address,
    start: OwnerSet,
  ) {
    let prev = SENTINEL_OWNERS;
    for (const owner of start.owners) {
      this.next.set(prev, getAddress(owner));
      prev = getAddress(owner);
    }
    this.next.set(prev, SENTINEL_OWNERS);
    this.count = start.owners.length;
    this.threshold = start.threshold;
  }

  owners(): Address[] {
    const owners: Address[] = [];
    let at = this.next.get(SENTINEL_OWNERS)!;
    while (at !== SENTINEL_OWNERS) {
      owners.push(at);
      at = this.next.get(at)!;
      if (owners.length > this.count) throw new Error("broken list");
    }
    return owners;
  }

  private require(ok: boolean, code: string) {
    if (!ok) throw new Error(code);
  }

  private setThreshold(t: bigint) {
    this.require(t <= BigInt(this.count), "GS201");
    this.require(t >= BigInt(1), "GS202");
    this.threshold = Number(t);
  }

  private requireNewOwner(owner: Address) {
    this.require(
      owner !== zeroAddress && owner !== SENTINEL_OWNERS && owner !== this.address,
      "GS203",
    );
    this.require(!this.next.has(owner), "GS204");
  }

  private requireListed(prev: Address, owner: Address) {
    this.require(owner !== zeroAddress && owner !== SENTINEL_OWNERS, "GS203");
    this.require(this.next.get(prev) === owner, "GS205");
  }

  execute(call: SafeCall) {
    expect(call.to).toBe(this.address);
    expect(call.value).toBe(BigInt(0));
    const decoded = decodeFunctionData({ abi: SAFE_ABI, data: call.data! });
    switch (decoded.functionName) {
      case "addOwnerWithThreshold": {
        const [owner, t] = decoded.args;
        this.requireNewOwner(owner);
        this.next.set(owner, this.next.get(SENTINEL_OWNERS)!);
        this.next.set(SENTINEL_OWNERS, owner);
        this.count++;
        if (BigInt(this.threshold) !== t) this.setThreshold(t);
        break;
      }
      case "removeOwner": {
        const [prev, owner, t] = decoded.args;
        this.require(BigInt(this.count - 1) >= t, "GS201");
        this.requireListed(prev, owner);
        this.next.set(prev, this.next.get(owner)!);
        this.next.delete(owner);
        this.count--;
        if (BigInt(this.threshold) !== t) this.setThreshold(t);
        break;
      }
      case "swapOwner": {
        const [prev, oldOwner, newOwner] = decoded.args;
        this.requireNewOwner(newOwner);
        this.requireListed(prev, oldOwner);
        this.next.set(newOwner, this.next.get(oldOwner)!);
        this.next.set(prev, newOwner);
        this.next.delete(oldOwner);
        break;
      }
      case "changeThreshold":
        this.setThreshold(decoded.args[0]);
        break;
      default:
        throw new Error(`unexpected call ${decoded.functionName}`);
    }
    // Between any two calls the Safe must stay usable.
    expect(this.threshold).toBeGreaterThanOrEqual(1);
    expect(this.threshold).toBeLessThanOrEqual(this.owners().length);
  }
}

function replay(from: OwnerSet, to: OwnerSet): SafeCall[] {
  const calls = ownerTransitionCalls({ safe: SAFE, from, to });
  const model = new SafeModel(SAFE, from);
  for (const call of calls) model.execute(call);
  expect(ascending(model.owners())).toEqual(ascending(to.owners.map((o) => getAddress(o))));
  expect(model.threshold).toBe(to.threshold);
  return calls;
}

const functionNames = (calls: SafeCall[]) =>
  calls.map((c) => decodeFunctionData({ abi: SAFE_ABI, data: c.data! }).functionName);

// mulberry32: a small seeded generator, so every run sees the same pairs.
function seeded(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

describe("the Safe model", () => {
  const model = () => new SafeModel(SAFE, { owners: [A, B, C], threshold: 2 });
  const run = (data: `0x${string}`) => () => model().execute({ to: SAFE, value: BigInt(0), data });

  it("reverts like Safe 1.4.1", () => {
    expect(run(changeThresholdData(BigInt(4)))).toThrow("GS201");
    expect(run(removeOwnerData([A, B, C], A, BigInt(3)))).toThrow("GS201");
    expect(run(changeThresholdData(BigInt(0)))).toThrow("GS202");
    for (const bad of [zeroAddress, SENTINEL_OWNERS, SAFE]) {
      expect(run(addOwnerWithThresholdData(bad, BigInt(2)))).toThrow("GS203");
      expect(run(swapOwnerData([A, B, C], A, bad))).toThrow("GS203");
    }
    expect(run(addOwnerWithThresholdData(B, BigInt(2)))).toThrow("GS204");
    expect(run(swapOwnerData([A, B, C], A, B))).toThrow("GS204");
    // Calldata built from another list order points at the wrong previous owner.
    expect(run(removeOwnerData([C, B, A], B, BigInt(2)))).toThrow("GS205");
    expect(run(swapOwnerData([C, B, A], B, D))).toThrow("GS205");
  });
});

describe("sameOwnerSet", () => {
  it("ignores order and case", () => {
    const lower = B.toLowerCase() as Address;
    expect(sameOwnerSet({ owners: [A, B], threshold: 2 }, { owners: [lower, A], threshold: 2 })).toBe(true);
  });

  it("sees another threshold, signer or count", () => {
    const set: OwnerSet = { owners: [A, B], threshold: 1 };
    expect(sameOwnerSet(set, { owners: [A, B], threshold: 2 })).toBe(false);
    expect(sameOwnerSet(set, { owners: [A, C], threshold: 1 })).toBe(false);
    expect(sameOwnerSet(set, { owners: [A, B, C], threshold: 1 })).toBe(false);
  });
});

describe("ownerTransitionCalls", () => {
  it("is empty for equal sets", () => {
    const from: OwnerSet = { owners: [C, A, B], threshold: 2 };
    expect(replay(from, { owners: [A, B, C], threshold: 2 })).toEqual([]);
  });

  it("changes only the threshold", () => {
    const calls = replay({ owners: [A, B, C], threshold: 1 }, { owners: [C, B, A], threshold: 3 });
    expect(functionNames(calls)).toEqual(["changeThreshold"]);
  });

  it("swaps, then adds, then raises the threshold", () => {
    const calls = replay({ owners: [A, B], threshold: 2 }, { owners: [A, C, D, E], threshold: 3 });
    expect(functionNames(calls)).toEqual([
      "swapOwner",
      "addOwnerWithThreshold",
      "addOwnerWithThreshold",
      "changeThreshold",
    ]);
  });

  it("shrinks to one signer, lowering the threshold on the way", () => {
    const calls = replay({ owners: [A, B, C, D], threshold: 4 }, { owners: [C], threshold: 1 });
    expect(functionNames(calls)).toEqual(["removeOwner", "removeOwner", "removeOwner"]);
  });

  it("replaces every signer", () => {
    replay({ owners: [A, B], threshold: 2 }, { owners: [C, D], threshold: 2 });
  });

  it("gives the same calldata whatever the order and case of the target", () => {
    const from: OwnerSet = { owners: [B, A, C], threshold: 2 };
    const one = replay(from, { owners: [D, E, A], threshold: 2 });
    const two = replay(from, { owners: [A, E.toLowerCase() as Address, D], threshold: 2 });
    expect(two).toEqual(one);
  });

  it("refuses sets a Safe cannot hold", () => {
    const good: OwnerSet = { owners: [A, B], threshold: 1 };
    const bad: OwnerSet[] = [
      { owners: [], threshold: 1 },
      { owners: [A], threshold: 0 },
      { owners: [A], threshold: 2 },
      { owners: [A, B], threshold: 1.5 },
      { owners: [A, A.toLowerCase() as Address], threshold: 1 },
      { owners: [A, zeroAddress], threshold: 1 },
      { owners: [A, SENTINEL_OWNERS], threshold: 1 },
      { owners: [A, SAFE], threshold: 1 },
    ];
    for (const set of bad) {
      for (const [from, to] of [
        [set, good],
        [good, set],
        [set, set],
      ]) {
        expect(() => ownerTransitionCalls({ safe: SAFE, from, to })).toThrow(
          expect.objectContaining({ code: "invalid_state" }),
        );
      }
    }
  });

  it("reaches the target for random pairs of 1 to 8 signers", () => {
    const random = seeded(42220);
    const pool = Array.from({ length: 20 }, (_, i) => addr(i + 1));
    const shuffled = <T>(items: T[]) => {
      const out = [...items];
      for (let i = out.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    };
    const withThreshold = (owners: Address[]) => ({ owners, threshold: 1 + random(owners.length) });
    const seen = { disjoint: 0, shrinkToOne: 0, growFromOne: 0, thresholdOnly: 0, mixed: 0 };
    const shapes = Object.keys(seen) as (keyof typeof seen)[];

    for (let i = 0; i < 1000; i++) {
      const shape = shapes[i % shapes.length];
      const picked = shuffled(pool);
      const size = () => 1 + random(8);
      const fromOwners = picked.slice(0, shape === "growFromOne" ? 1 : size());
      let toOwners: Address[];
      if (shape === "disjoint") toOwners = picked.slice(fromOwners.length, fromOwners.length + size());
      else if (shape === "thresholdOnly") toOwners = shuffled(fromOwners);
      else {
        // Some signers stay, the rest come from outside `from`.
        const count = shape === "shrinkToOne" ? 1 : size();
        const kept = shuffled(fromOwners).slice(0, random(Math.min(count, fromOwners.length) + 1));
        const fresh = picked.slice(fromOwners.length, fromOwners.length + count - kept.length);
        toOwners = shuffled([...kept, ...fresh]);
      }
      const from = withThreshold(fromOwners);
      const to = withThreshold(toOwners);
      const calls = replay(from, to);
      seen[shape]++;

      const removed = from.owners.filter((o) => !to.owners.includes(o)).length;
      const added = to.owners.filter((o) => !from.owners.includes(o)).length;
      // One call per changed signer, plus at most one for the threshold.
      expect(calls.length - Math.max(removed, added)).toBeGreaterThanOrEqual(0);
      expect(calls.length - Math.max(removed, added)).toBeLessThanOrEqual(1);
      expect(calls.length === 0).toBe(sameOwnerSet(from, to));
    }
    expect(seen).toEqual({
      disjoint: 200,
      shrinkToOne: 200,
      growFromOne: 200,
      thresholdOnly: 200,
      mixed: 200,
    });
  });
});

describe("findFoundingSet", () => {
  const at = (day: number) => new Date(Date.UTC(2026, 0, day));
  const row = (address: Address, day: number) => ({ address, addedAt: at(day) });
  const predict = (s: OwnerSet): Address =>
    getAddress(`0x${keccak256(toHex(`${s.owners.join()}:${s.threshold}`)).slice(-40)}`);
  const safeOf = (owners: Address[], threshold: number) =>
    predict({ owners: ascending(owners), threshold });

  it("finds the founders despite later additions and removals", () => {
    // Removed signers keep their row; input order is not the age order.
    const rows = [row(D, 3), row(B, 1), row(E, 5), row(A, 1), row(C, 2)];
    expect(findFoundingSet({ rows, address: safeOf([A, B], 2), predict })).toEqual({
      owners: ascending([A, B]),
      threshold: 2,
    });
  });

  it("returns checksummed owners, ascending, from lower-case rows", () => {
    const rows = [B, C, A].map((o) => ({ address: o.toLowerCase(), addedAt: at(1) }));
    const address = safeOf([A, B, C], 2).toLowerCase() as Address;
    expect(findFoundingSet({ rows, address, predict })).toEqual({
      owners: ascending([A, B, C]),
      threshold: 2,
    });
  });

  it("counts a signer with two rows once", () => {
    const rows = [row(A, 1), row(B, 1), row(A, 2), row(C, 1)];
    expect(findFoundingSet({ rows, address: safeOf([A, B, C], 3), predict })).toEqual({
      owners: ascending([A, B, C]),
      threshold: 3,
    });
  });

  it("is null when nothing matches", () => {
    const rows = [row(A, 1), row(B, 2)];
    // B alone is not a prefix by age.
    expect(findFoundingSet({ rows, address: safeOf([B], 1), predict })).toBeNull();
    expect(findFoundingSet({ rows: [], address: safeOf([A], 1), predict })).toBeNull();
  });

  it("searches 20 rows and gives up beyond", () => {
    const rows = Array.from({ length: 21 }, (_, i) => row(addr(i + 1), i + 1));
    const address = safeOf(rows.slice(0, 20).map((r) => r.address), 20);
    expect(findFoundingSet({ rows: rows.slice(0, 20), address, predict })?.threshold).toBe(20);
    expect(findFoundingSet({ rows, address: safeOf([addr(1)], 1), predict })).toBeNull();
  });

  it("works with the real CREATE2 prediction", () => {
    const real = (s: OwnerSet) =>
      predictSafeAddress({
        proxyFactory: addr(2000),
        singleton: addr(2001),
        initializer: safeSetupData({
          owners: s.owners,
          threshold: BigInt(s.threshold),
          fallbackHandler: addr(2002),
        }),
        saltNonce: BigInt(7),
        proxyCreationCode: "0x6000",
      });
    const founding: OwnerSet = { owners: ascending([A, B, C]), threshold: 2 };
    const rows = [row(C, 1), row(A, 1), row(B, 1), row(D, 2)];
    expect(findFoundingSet({ rows, address: real(founding), predict: real })).toEqual(founding);
  });
});

describe("founderState", () => {
  const passkey = {
    approved: false,
    kind: "PASSKEY" as const,
    isAdmin: true,
    replaced: false,
    lost: false,
    keyPresent: false,
  };
  const member = { ...passkey, kind: "MEMBER" as const, keyPresent: true };

  it.each<[FounderState, Parameters<typeof founderState>[0]]>([
    ["approved", { ...passkey, approved: true, isAdmin: false, lost: true }],
    ["ready", passkey],
    ["ready", member],
    ["check", { ...passkey, replaced: true }],
    ["lost", { ...passkey, replaced: true, lost: true }],
    ["lost", { ...passkey, lost: true, isAdmin: false }],
    ["left_team", { ...passkey, replaced: true, isAdmin: false }],
    ["left_team", { ...member, isAdmin: false }],
    ["key_deleted", { ...member, keyPresent: false }],
    ["key_deleted", { ...member, keyPresent: false, isAdmin: false }],
    ["external", { ...passkey, kind: "EXTERNAL", isAdmin: false }],
  ])("%s", (state, input) => {
    expect(founderState(input)).toBe(state);
  });
});

describe("activationPhase", () => {
  const base: Parameters<typeof activationPhase>[0] = {
    status: null,
    states: ["ready", "ready", "external"],
    threshold: 2,
    oneClick: false,
    stale: false,
    blocked: false,
    noGas: false,
    error: false,
  };
  const all = { stale: true, blocked: true, noGas: true, error: true };

  it("is ready without a row, collecting with one", () => {
    expect(activationPhase(base)).toBe("ready");
    expect(activationPhase({ ...base, status: "ACTIVATING" })).toBe("collecting");
  });

  it("takes the first matching phase", () => {
    expect(activationPhase({ ...base, ...all, status: "ACTIVE" })).toBe("active");
    expect(activationPhase({ ...base, ...all, status: "DEPLOYING" })).toBe("deploying");
    const row = { ...base, status: "ACTIVATING" as const };
    expect(activationPhase({ ...row, ...all })).toBe("blocked");
    expect(activationPhase({ ...row, ...all, blocked: false })).toBe("stale");
    expect(activationPhase({ ...row, noGas: true, error: true })).toBe("no_gas");
    expect(activationPhase({ ...row, error: true })).toBe("failed");
  });

  it("is blocked when too few founders can still approve", () => {
    const unable: FounderState[] = ["lost", "left_team", "key_deleted", "external"];
    expect(activationPhase({ ...base, states: ["ready", ...unable] })).toBe("blocked");
    for (const second of ["approved", "ready", "check"] as const) {
      expect(activationPhase({ ...base, states: ["approved", second, ...unable] })).toBe("ready");
    }
  });

  it("needs no founder in one click", () => {
    const oneClick = { ...base, oneClick: true, states: ["external", "lost"] as FounderState[] };
    expect(activationPhase(oneClick)).toBe("ready");
    expect(activationPhase({ ...oneClick, status: "ACTIVATING" })).toBe("ready");
    expect(activationPhase({ ...oneClick, blocked: true })).toBe("blocked");
  });
});

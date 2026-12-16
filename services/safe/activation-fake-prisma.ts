// SPDX-License-Identifier: AGPL-3.0-or-later

// In-memory stand-in for the slice of Prisma the Celo activation, the key
// hold and retireServerKeys use, for their unit tests only. Where: equality,
// null, { in }, { not }, { lt }, { gt }, and a nested `safe: {...}` filter.
// Also OR: [...]. Data: plain values and { increment }. Uniques that matter here raise P2002.
// Deleting a FundSafe cascades to its transactions, signatures and owners.
// $transaction(fn) rolls every table back when fn throws.

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const TABLES = [
  "fund",
  "fundSafe",
  "fundSafeOwner",
  "fundSafeTransaction",
  "fundSafeSignature",
  "fundPasskeySigner",
  "fundSigner",
  "fundMember",
  "user",
] as const;
type Table = (typeof TABLES)[number];

const UNIQUES: Partial<Record<Table, string[][]>> = {
  fundSafe: [["primarySafeId", "chainId"], ["fundId", "chainId", "address"]],
  fundSafeTransaction: [["safeTxHash"]],
  fundSafeSignature: [["transactionId", "ownerAddress"]],
  fundSafeOwner: [["safeId", "address"]],
};

const DEFAULTS: Partial<Record<Table, () => Row>> = {
  fundSafe: () => ({
    archivedAt: null,
    errorMessage: null,
    configWarning: null,
    deployTxHash: null,
    primarySafeId: null,
    foundingOwners: [],
    foundingThreshold: null,
    activationBroadcasts: 0,
    lastSyncedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }),
  fundSafeTransaction: () => ({
    status: "PENDING",
    txHash: null,
    executedAt: null,
    executedBy: null,
    errorMessage: null,
    createdAt: new Date(),
  }),
  fundSafeSignature: () => ({ signedAt: new Date(), passkeyId: null, signerId: null, userId: null }),
  fundSafeOwner: () => ({ addedAt: new Date(), removedAt: null, signerId: null, passkeyId: null, label: null }),
  fundPasskeySigner: () => ({ replacedAt: null, lostAt: null, deployedAt: null, counter: 0, transports: null }),
};

let seq = 0;

export function createActivationFake() {
  const db = Object.fromEntries(TABLES.map((t) => [t, [] as Row[]])) as Record<Table, Row[]>;
  const failOn = new Set<string>(); // "table.method" that throws

  function matchValue(v: unknown, cond: unknown): boolean {
    if (cond === undefined) return true;
    if (cond === null) return v === null || v === undefined;
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    if (typeof cond === "object" && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if ("in" in c) return (c.in as unknown[]).includes(v);
      if ("not" in c) return c.not === null ? v !== null && v !== undefined : v !== c.not;
      if ("lt" in c) return v != null && toNum(v) < toNum(c.lt);
      if ("gt" in c) return v != null && toNum(v) > toNum(c.gt);
      return false;
    }
    return v === cond;
  }
  const toNum = (v: unknown) => (v instanceof Date ? v.getTime() : (v as number));

  function matches(table: Table, row: Row, where: Where | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([k, cond]) => {
      if (k === "OR") return (cond as Where[]).some((w) => matches(table, row, w));
      if (k === "safe" && cond && typeof cond === "object") {
        const safe = db.fundSafe.find((s) => s.id === row.safeId);
        return Boolean(safe) && matches("fundSafe", safe!, cond as Where);
      }
      return matchValue(row[k], cond);
    });
  }

  function checkUnique(table: Table, row: Row, ignore?: Row) {
    for (const cols of UNIQUES[table] ?? []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      const clash = db[table].some((r) => r !== ignore && cols.every((c) => r[c] === row[c]));
      if (clash) throw Object.assign(new Error(`Unique constraint failed on ${cols.join(",")}`), { code: "P2002" });
    }
  }

  function apply(table: Table, row: Row, data: Row) {
    const next = { ...row };
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === "object" && "increment" in (v as Row)) next[k] = (row[k] as number) + ((v as Row).increment as number);
      else next[k] = v;
    }
    if (table === "fundSafe") next.updatedAt = new Date(Math.max(Date.now(), ((row.updatedAt as Date)?.getTime() ?? 0) + 1));
    checkUnique(table, next, row);
    Object.assign(row, next);
  }

  function cascade(safeIds: unknown[]) {
    const txIds = db.fundSafeTransaction.filter((t) => safeIds.includes(t.safeId)).map((t) => t.id);
    db.fundSafeSignature = db.fundSafeSignature.filter((s) => !txIds.includes(s.transactionId));
    db.fundSafeTransaction = db.fundSafeTransaction.filter((t) => !safeIds.includes(t.safeId));
    db.fundSafeOwner = db.fundSafeOwner.filter((o) => !safeIds.includes(o.safeId));
  }

  const guard = (table: Table, method: string) => {
    if (failOn.has(`${table}.${method}`)) throw new Error(`${table}.${method} failed (test)`);
  };

  function model(table: Table) {
    return {
      findFirst: async (a: { where?: Where } = {}) => {
        guard(table, "findFirst");
        const r = db[table].find((row) => matches(table, row, a.where));
        return r ? { ...r } : null;
      },
      findUnique: async (a: { where: Where }) => {
        guard(table, "findUnique");
        const r = db[table].find((row) => matches(table, row, a.where));
        return r ? { ...r } : null;
      },
      findMany: async (a: { where?: Where } = {}) => {
        guard(table, "findMany");
        return db[table].filter((row) => matches(table, row, a.where)).map((r) => ({ ...r }));
      },
      count: async (a: { where?: Where } = {}) => {
        guard(table, "count");
        return db[table].filter((row) => matches(table, row, a.where)).length;
      },
      create: async (a: { data: Row }) => {
        guard(table, "create");
        const row = { id: `${table}-${++seq}`, ...(DEFAULTS[table]?.() ?? {}), ...a.data };
        checkUnique(table, row);
        db[table].push(row);
        return { ...row };
      },
      update: async (a: { where: Where; data: Row }) => {
        const row = db[table].find((r) => matches(table, r, a.where));
        if (!row) throw Object.assign(new Error("not found"), { code: "P2025" });
        apply(table, row, a.data);
        return { ...row };
      },
      updateMany: async (a: { where?: Where; data: Row }) => {
        guard(table, "updateMany");
        const rows = db[table].filter((r) => matches(table, r, a.where));
        for (const r of rows) apply(table, r, a.data);
        return { count: rows.length };
      },
      deleteMany: async (a: { where?: Where } = {}) => {
        const gone = db[table].filter((r) => matches(table, r, a.where));
        db[table] = db[table].filter((r) => !gone.includes(r));
        if (table === "fundSafe") cascade(gone.map((r) => r.id));
        return { count: gone.length };
      },
    };
  }

  const prisma = {
    ...(Object.fromEntries(TABLES.map((t) => [t, model(t)])) as Record<Table, ReturnType<typeof model>>),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snapshot = Object.fromEntries(TABLES.map((t) => [t, db[t].map((r) => ({ ...r }))])) as Record<Table, Row[]>;
      try {
        return await fn(prisma);
      } catch (e) {
        for (const t of TABLES) db[t] = snapshot[t];
        throw e;
      }
    },
  };

  return {
    db,
    prisma,
    failOn,
    reset() {
      for (const t of TABLES) db[t] = [];
      failOn.clear();
    },
  };
}

export const activationFake = createActivationFake();

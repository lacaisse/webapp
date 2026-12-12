// SPDX-License-Identifier: AGPL-3.0-or-later
// No `server-only` here on purpose: this decides when a money operation counts
// as done, so it is unit-tested (resolve.test.ts) with the bundler and the
// chain read injected. Same trade-off as ./reconcile.ts.
import {
  getTxReceiptWithLogs,
  getUserOpTx,
  TRANSFER_TOPIC,
  type TxReceiptWithLogs,
} from "@/services/token/userop";

// Resolution of a submitted TokenOperation (PENDING with a hash) to a verdict,
// for the operation-status cron and the in-line "direct" allocation.
//
// The hash on the row is normally the userOp hash the bundler answered with
// (La Caisse's own submissions, and the ones Citizen Pay's REST top-up made
// before La Caisse minted itself). The bundler resolves it to the mined tx.
// A row can also hold a plain tx hash (a flow that stored the mined tx before
// its bookkeeping failed); the bundler does not know those, so a "pending"
// answer with no tx falls back to reading the hash as a tx.
//
// A tx that mined is NOT taken as proof the tokens moved. The Citizen Wallet
// entry point runs the call through the Safe's execTransactionFromModule,
// which returns false instead of reverting when the inner call fails (a Safe
// without MINTER_ROLE, for one), so the bundle can mine with status 1 and no
// mint in it. A MINT is only confirmed on a Transfer(0x0 → account, amount)
// log from the fund token in the receipt. Other types (BURN, TRANSFER) are
// confirmed on a successful receipt, as before.
//
// No timeout verdict for an op the bundler KNOWS (pending / submitted): it
// stays "pending" for the next tick (an accepted userop normally settles, just
// not always fast; see reconcile.ts). A hash the bundler has never heard of
// and that is no mined tx either, older than UNKNOWN_HASH_GIVE_UP_MS, is
// failed: nothing was queued under it (e.g. an eth_sendUserOperation that
// timed out before the bundler took it), so nothing can land from it, and
// leaving it PENDING would block the member and clog the cron's batch. A
// "timeout" or "reverted" answer that names a mined tx is judged on that tx's
// receipt, never on the word alone.

export const UNKNOWN_HASH_GIVE_UP_MS = 6 * 60 * 60 * 1000;

export type ResolveInput = {
  chainId: number;
  hash: string;
  type: string; // TokenOperation.type
  token: string | null; // fund token, required to verify a MINT
  account: string | null; // the op's target account
  amountUnits: bigint | null; // the op's amount in token units
  // When the hash was stored (op.submittedAt) and now: only used to give up
  // on a hash the bundler never knew. Absent = never give up.
  submittedAt?: Date;
  now?: Date;
};

export type ResolveOutcome =
  | { kind: "confirmed"; txHash: string }
  | { kind: "failed"; message: string; txHash: string | null }
  | { kind: "pending" };

export type ResolveDeps = {
  resolveUserOp: typeof getUserOpTx;
  receipt: typeof getTxReceiptWithLogs;
};

const defaultDeps: ResolveDeps = {
  resolveUserOp: getUserOpTx,
  receipt: getTxReceiptWithLogs,
};

const ZERO_TOPIC = "0x" + "0".repeat(64);

function topicFor(address: string): string {
  return "0x" + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

/** Does the receipt carry Transfer(0x0 → to, amount) from `token`? Pure. */
export function receiptHasMint(
  receipt: TxReceiptWithLogs,
  token: string,
  to: string,
  amountUnits: bigint,
): boolean {
  const tokenLc = token.toLowerCase();
  const toTopic = topicFor(to);
  return receipt.logs.some((l) => {
    if (l.address.toLowerCase() !== tokenLc) return false;
    const t = l.topics.map((x) => x.toLowerCase());
    if (t.length < 3 || t[0] !== TRANSFER_TOPIC) return false;
    if (t[1] !== ZERO_TOPIC || t[2] !== toTopic) return false;
    try {
      return BigInt(l.data === "0x" ? 0 : l.data) === amountUnits;
    } catch {
      return false;
    }
  });
}

/** Verdict on a mined receipt for this op. */
export function judgeReceipt(
  input: ResolveInput,
  receipt: TxReceiptWithLogs,
): ResolveOutcome {
  const txHash = receipt.transactionHash;
  if (receipt.status !== "success") {
    return { kind: "failed", message: `tx ${txHash} reverted on chain`, txHash };
  }
  if (input.type !== "MINT") return { kind: "confirmed", txHash };
  if (!input.token || !input.account || input.amountUnits == null) {
    // Cannot verify: leave it for a human (reconcile) rather than guess.
    return { kind: "pending" };
  }
  if (receiptHasMint(receipt, input.token, input.account, input.amountUnits)) {
    return { kind: "confirmed", txHash };
  }
  return {
    kind: "failed",
    message: `tx ${txHash} mined but minted nothing to ${input.account} (no Transfer from 0x0 for ${input.amountUnits} units: minter role missing?)`,
    txHash,
  };
}

export async function resolveOperation(
  input: ResolveInput,
  deps: ResolveDeps = defaultDeps,
): Promise<ResolveOutcome> {
  const res = await deps.resolveUserOp(input.chainId, input.hash);
  if (res.status === "reverted" || res.status === "timeout") {
    if (res.txHash) {
      // Judge the named tx itself: "timeout" may only mean the bundler
      // stopped waiting while the tx still mined.
      const r = await deps.receipt({ chainId: input.chainId, txHash: res.txHash });
      if (r) return judgeReceipt(input, r);
      if (res.status === "timeout") return { kind: "pending" };
    }
    return {
      kind: "failed",
      message: `userop ${res.status} [userOp ${input.hash}]`,
      txHash: res.txHash,
    };
  }
  if (res.status === "success" && res.txHash) {
    const receipt = await deps.receipt({ chainId: input.chainId, txHash: res.txHash });
    if (!receipt) return { kind: "pending" }; // node lags the bundler
    return judgeReceipt(input, receipt);
  }
  if (res.status === "pending" && !res.txHash) {
    // Unknown to the bundler: the row may hold a mined tx hash itself.
    const asTx = await deps.receipt({ chainId: input.chainId, txHash: input.hash });
    if (asTx) return judgeReceipt(input, asTx);
    if (
      input.submittedAt &&
      (input.now ?? new Date()).getTime() - input.submittedAt.getTime() > UNKNOWN_HASH_GIVE_UP_MS
    ) {
      return {
        kind: "failed",
        message: `hash ${input.hash} unknown to the bundler and not a mined tx after ${UNKNOWN_HASH_GIVE_UP_MS / 3_600_000} h: nothing was queued`,
        txHash: null,
      };
    }
  }
  return { kind: "pending" };
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";

import { isLoneOwnerChange, refusesApproval, rowErrorKind, sideAction, sideState, wholePairWithdrawRight } from "./pair-rules";

describe("rowErrorKind", () => {
  it("knows the service's prefixes ", () => {
    expect(rowErrorKind("match_stale: Gnosis's signers changed since")).toBe("match_stale");
    expect(rowErrorKind("chains_differ: signer changes now go on Gnosis and Celo together")).toBe("chains_differ");
    expect(rowErrorKind("relayer_no_gas: low")).toBe("relayer_no_gas");
    expect(rowErrorKind("change_one_chain: proposed for Gnosis only")).toBe("change_one_chain");
  });
  it("leaves everything else to the existing mechanisms", () => {
    expect(rowErrorKind(null)).toBeNull();
    expect(rowErrorKind("")).toBeNull();
    expect(rowErrorKind("tx_mismatch: owner")).toBeNull();
    expect(rowErrorKind("check_unavailable: rpc")).toBeNull();
    expect(rowErrorKind("execution reverted")).toBeNull();
  });
  it("refuses approval only for a stale match and a lone change", () => {
    expect(refusesApproval("match_stale")).toBe(true);
    expect(refusesApproval("chains_differ")).toBe(true);
    expect(refusesApproval("change_one_chain")).toBe(true);
    expect(refusesApproval("relayer_no_gas")).toBe(false);
    expect(refusesApproval(null)).toBe(false);
  });
});

describe("sideState", () => {
  it("reads the row and what this browser just did", () => {
    expect(sideState({ status: "PENDING", signedByMe: false })).toBe("open");
    expect(sideState({ status: "PENDING", signedByMe: true })).toBe("approved");
    expect(sideState({ status: "PENDING", signedByMe: false, localSigned: true })).toBe("approved");
    expect(sideState({ status: "PENDING", signedByMe: false, localExecuted: true })).toBe("done");
    expect(sideState({ status: "EXECUTED", signedByMe: false })).toBe("done");
    expect(sideState({ status: "EXECUTING", signedByMe: true })).toBe("executing");
    expect(sideState({ status: "FAILED", signedByMe: true })).toBe("failed");
    expect(sideState({ status: "SUPERSEDED", signedByMe: false })).toBe("replaced");
  });
});

describe("sideAction", () => {
  const base = { canAct: true, signer: "passkey" as const, own: false, ownBlocked: false };
  it("offers the open side's button only", () => {
    expect(sideAction({ ...base, state: "open" })).toBe("approve");
    expect(sideAction({ ...base, state: "approved" })).toBeNull();
    expect(sideAction({ ...base, state: "done" })).toBeNull();
    expect(sideAction({ ...base, state: "executing" })).toBeNull();
    expect(sideAction({ ...base, state: "replaced" })).toBeNull();
  });
  it("retries a failed side, for any signer", () => {
    expect(sideAction({ ...base, state: "failed" })).toBe("retry");
    expect(sideAction({ ...base, signer: "server_key", state: "failed" })).toBe("retry");
  });
  it("retries a side the relayer could not pay for, signed or not by the viewer", () => {
    expect(sideAction({ ...base, state: "approved", noGas: true })).toBe("retry");
    expect(sideAction({ ...base, state: "open", noGas: true })).toBe("retry");
    expect(sideAction({ ...base, state: "done", noGas: true })).toBeNull();
    expect(sideAction({ ...base, canAct: false, state: "approved", noGas: true })).toBeNull();
    expect(sideAction({ ...base, own: true, ownBlocked: true, state: "approved", noGas: true })).toBeNull();
  });
  it("a server key approves in its own dialog here and by a link on the other network", () => {
    expect(sideAction({ ...base, signer: "server_key", own: true, state: "open" })).toBe("approve_server_key");
    expect(sideAction({ ...base, signer: "server_key", state: "open" })).toBe("approve_link");
  });
  it("offers nothing to someone who cannot sign, or on a blocked own side", () => {
    expect(sideAction({ ...base, signer: null, state: "open" })).toBeNull();
    expect(sideAction({ ...base, canAct: false, state: "open" })).toBeNull();
    expect(sideAction({ ...base, own: true, ownBlocked: true, state: "open" })).toBeNull();
    expect(sideAction({ ...base, own: true, ownBlocked: true, state: "failed" })).toBeNull();
    // the other side's block is unknown here: its own card decides
    expect(sideAction({ ...base, ownBlocked: true, state: "open" })).toBe("approve");
  });
});

describe("isLoneOwnerChange (shared with proposals.ts)", () => {
  const base = { kind: "ADD_OWNER", pairId: null, summary: { kind: "ADD_OWNER" }, onGnosisRow: true, accountOnBothChains: true };
  it("an unpaired owner change on a two-chain account is lone", () => {
    for (const kind of ["ADD_OWNER", "REMOVE_OWNER", "SWAP_OWNER", "CHANGE_THRESHOLD"]) {
      expect(isLoneOwnerChange({ ...base, kind, summary: { kind } })).toBe(true);
    }
    expect(isLoneOwnerChange({ ...base, onGnosisRow: false })).toBe(true);
  });
  it("a pair side, a match, a transfer or a one-chain account is not", () => {
    expect(isLoneOwnerChange({ ...base, pairId: "p1" })).toBe(false);
    expect(isLoneOwnerChange({ ...base, kind: "MATCH_OWNERS" })).toBe(false);
    expect(isLoneOwnerChange({ ...base, kind: "TOKEN_TRANSFER" })).toBe(false);
    expect(isLoneOwnerChange({ ...base, accountOnBothChains: false })).toBe(false);
  });
  it("the gnosis_only mark counts on the Gnosis row only", () => {
    const summary = { kind: "ADD_OWNER", scope: "gnosis_only" };
    expect(isLoneOwnerChange({ ...base, summary })).toBe(false);
    expect(isLoneOwnerChange({ ...base, summary, onGnosisRow: false })).toBe(true);
    expect(isLoneOwnerChange({ ...base, summary: { kind: "ADD_OWNER", scope: "both" } })).toBe(true);
    expect(isLoneOwnerChange({ ...base, summary: null })).toBe(true);
  });
});

describe("wholePairWithdrawRight", () => {
  it("only when every open side allows it", () => {
    expect(wholePairWithdrawRight([{ status: "PENDING", right: "safe_owner" }, { status: "PENDING", right: "safe_owner" }])).toBe("safe_owner");
    expect(wholePairWithdrawRight([{ status: "PENDING", right: null }, { status: "PENDING", right: "safe_owner" }])).toBeNull();
    expect(wholePairWithdrawRight([{ status: "PENDING", right: "safe_owner" }, { status: "FAILED", right: null }])).toBeNull();
  });
  it("sides that ran or were replaced do not count; a side being sent refuses", () => {
    expect(wholePairWithdrawRight([{ status: "EXECUTED", right: null }, { status: "PENDING", right: "proposer" }])).toBe("proposer");
    expect(wholePairWithdrawRight([{ status: "SUPERSEDED", right: null }, { status: "SUPERSEDED", right: null }])).toBeNull();
    expect(wholePairWithdrawRight([{ status: "EXECUTING", right: "proposer" }, { status: "PENDING", right: "proposer" }])).toBeNull();
  });
});

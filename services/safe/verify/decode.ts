// SPDX-License-Identifier: AGPL-3.0-or-later

// Strict decoder of a stored Safe transaction (isomorphic: viem only). Every
// recognised call is re-encoded and compared byte for byte with the input, so
// trailing bytes, dirty padding or a non-canonical offset make it "unknown".
// A function is recognised only on the contract it belongs to on that chain
// (verify/chains.ts): owner functions on the Safe itself, setPreSignature on
// the CoW settlement, withdraw / deposit on WXDAI, mint / burn on BREAD.
// ERC-20 transfer / approve are decoded on any other contract; whether that
// contract is a token the fund knows is the check's business (check.ts).
// A call that carries a value its decoded form has no field for is unknown,
// so no value can be hidden behind a token or owner call.

import {
  type AbiFunction,
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  size,
  slice,
  stringToHex,
} from "viem";

import { GPV2_SETTLEMENT_ABI, ORDER_UID_BYTES } from "@/services/convert/cow-order";
import { MULTI_SEND_ABI, SAFE_ABI } from "@/services/safe/abi";
import type { Address, Hex } from "@/services/safe/types";

import { verifyChain, type VerifyChain } from "./chains";
import type { DecodedCall, DecodedSafeTx, RawSafeTx } from "./types";

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
const UINT256_MAX = (BigInt(1) << BigInt(256)) - BigInt(1);
// Thresholds above this are no real Safe configuration: decoded as unknown.
export const MAX_THRESHOLD = 1_000;

const DOMAIN_TYPEHASH = keccak256(stringToHex("EIP712Domain(uint256 chainId,address verifyingContract)"));
const SAFE_TX_TYPEHASH = keccak256(
  stringToHex(
    "SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas," +
      "uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)",
  ),
);

const ERC20_CALLS_ABI = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const WXDAI_CALLS_ABI = [
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "wad", type: "uint256" }],
    outputs: [],
  },
] as const;

const BREAD_CALLS_ABI = [
  {
    type: "function",
    name: "mint",
    stateMutability: "payable",
    inputs: [{ name: "receiver", type: "address" }],
    outputs: [],
  },
  {
    type: "function",
    name: "burn",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "receiver", type: "address" },
    ],
    outputs: [],
  },
] as const;

const OWNER_FUNCTIONS = new Set(["addOwnerWithThreshold", "removeOwner", "swapOwner", "changeThreshold"]);
const SAFE_OWNER_ABI = SAFE_ABI.filter(
  (item): item is Extract<(typeof SAFE_ABI)[number], AbiFunction> =>
    item.type === "function" && OWNER_FUNCTIONS.has(item.name),
);

const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const UINT_RE = /^(?:0|[1-9][0-9]*)$/;

function isHexData(v: unknown): v is Hex {
  return typeof v === "string" && HEX_RE.test(v);
}

export function isStrictAddress(v: unknown): v is Address {
  return typeof v === "string" && isAddress(v, { strict: false });
}

/** A uint256 written as a canonical decimal string ("0", "12"; no sign, no leading zero, no exponent). */
export function parseUint256(v: unknown): bigint | null {
  if (typeof v !== "string" || v.length > 78 || !UINT_RE.test(v)) return null;
  const n = BigInt(v);
  return n <= UINT256_MAX ? n : null;
}

type Validated = {
  chainId: number;
  safe: Address;
  to: Address;
  value: bigint;
  data: Hex;
  operation: 0 | 1;
  nonce: bigint;
};

function validateRaw(raw: RawSafeTx): Validated {
  if (!raw || typeof raw !== "object") throw new Error("Safe transaction: not an object");
  const { chainId, safeAddress, to, value, data, operation, nonce } = raw as Record<string, unknown>;
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("Safe transaction: bad chainId");
  }
  if (!isStrictAddress(safeAddress)) throw new Error("Safe transaction: bad Safe address");
  if (!isStrictAddress(to)) throw new Error("Safe transaction: bad to");
  const v = parseUint256(value);
  if (v === null) throw new Error("Safe transaction: bad value");
  if (!isHexData(data)) throw new Error("Safe transaction: bad data");
  if (operation !== 0 && operation !== 1) throw new Error("Safe transaction: bad operation");
  if (typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error("Safe transaction: bad nonce");
  }
  return {
    chainId,
    safe: getAddress(safeAddress),
    to: getAddress(to),
    value: v,
    data: data.toLowerCase() as Hex,
    operation,
    nonce: BigInt(nonce),
  };
}

/**
 * The EIP-712 hashes of a Safe 1.4.1 SafeTx with the gas fields fixed at zero
 * (safeTxGas, baseGas, gasPrice = 0; gasToken, refundReceiver = 0x0). Written
 * out from the type hashes, independently of safe-tx.ts, and tested against
 * viem's hashTypedData and executed transactions.
 */
export function safeTxHashes(raw: RawSafeTx): { safeTxHash: Hex; domainHash: Hex; messageHash: Hex } {
  const v = validateRaw(raw);
  return hashesOf(v);
}

function hashesOf(v: Validated): { safeTxHash: Hex; domainHash: Hex; messageHash: Hex } {
  const domainHash = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [DOMAIN_TYPEHASH, BigInt(v.chainId), v.safe],
    ),
  );
  const zero = BigInt(0);
  const messageHash = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "uint8" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
      ],
      [
        SAFE_TX_TYPEHASH,
        v.to,
        v.value,
        keccak256(v.data),
        v.operation,
        zero,
        zero,
        zero,
        ZERO_ADDRESS,
        ZERO_ADDRESS,
        v.nonce,
      ],
    ),
  );
  const safeTxHash = keccak256(concat(["0x1901", domainHash, messageHash]));
  return { safeTxHash, domainHash, messageHash };
}

const same = (a: string, b: string | null | undefined): boolean =>
  !!b && a.toLowerCase() === b.toLowerCase();

function unknown(to: Address, value: bigint, data: Hex): DecodedCall {
  return { type: "unknown", to, value: value.toString(), data };
}

/** decodeFunctionData + re-encode; null unless the bytes are exactly the canonical encoding. */
function strictDecode<const abi extends readonly AbiFunction[]>(
  abi: abi,
  data: Hex,
): { functionName: string; args: readonly unknown[] } | null {
  if (size(data) < 4) return null;
  try {
    const decoded = decodeFunctionData({ abi: abi as readonly AbiFunction[], data });
    const again = encodeFunctionData({
      abi: abi as readonly AbiFunction[],
      functionName: decoded.functionName,
      args: (decoded.args ?? []) as readonly unknown[],
    });
    if (again.toLowerCase() !== data.toLowerCase()) return null;
    return { functionName: decoded.functionName, args: (decoded.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

function threshold(v: unknown): number | null {
  if (typeof v !== "bigint" || v < BigInt(1) || v > BigInt(MAX_THRESHOLD)) return null;
  return Number(v);
}

function decodeSafeCall(safe: Address, value: bigint, data: Hex): DecodedCall {
  if (data === "0x") {
    return value === BigInt(0) ? { type: "reject" } : { type: "native_transfer", to: safe, value: value.toString() };
  }
  if (value !== BigInt(0)) return unknown(safe, value, data);
  const d = strictDecode(SAFE_OWNER_ABI, data);
  if (!d) return unknown(safe, value, data);
  const a = d.args;
  switch (d.functionName) {
    case "addOwnerWithThreshold": {
      const t = threshold(a[1]);
      return t === null ? unknown(safe, value, data) : { type: "add_owner", owner: getAddress(a[0] as string), threshold: t };
    }
    case "removeOwner": {
      // a[0] is prevOwner: see check.ts for why it is not compared.
      const t = threshold(a[2]);
      return t === null
        ? unknown(safe, value, data)
        : { type: "remove_owner", owner: getAddress(a[1] as string), threshold: t };
    }
    case "swapOwner":
      return { type: "swap_owner", oldOwner: getAddress(a[1] as string), newOwner: getAddress(a[2] as string) };
    case "changeThreshold": {
      const t = threshold(a[0]);
      return t === null ? unknown(safe, value, data) : { type: "change_threshold", threshold: t };
    }
  }
  return unknown(safe, value, data);
}

function decodeErc20(to: Address, value: bigint, data: Hex): DecodedCall | null {
  if (value !== BigInt(0)) return null;
  const d = strictDecode(ERC20_CALLS_ABI, data);
  if (!d) return null;
  const [who, units] = d.args as [string, bigint];
  if (d.functionName === "transfer") {
    return { type: "erc20_transfer", token: to, to: getAddress(who), units: units.toString() };
  }
  return { type: "erc20_approve", token: to, spender: getAddress(who), units: units.toString() };
}

/** One plain call (operation 0) made by the Safe. */
export function decodeCall(chain: VerifyChain | null, safe: Address, to: Address, value: bigint, data: Hex): DecodedCall {
  to = getAddress(to);
  data = data.toLowerCase() as Hex;
  if (same(to, safe)) return decodeSafeCall(safe, value, data);
  if (data === "0x") return { type: "native_transfer", to, value: value.toString() };
  if (chain?.multiSendCallOnly && same(to, chain.multiSendCallOnly)) return unknown(to, value, data);
  if (chain?.cow && same(to, chain.cow.settlement)) {
    if (value !== BigInt(0)) return unknown(to, value, data);
    const d = strictDecode(GPV2_SETTLEMENT_ABI.filter((x) => x.type === "function" && x.name === "setPreSignature") as unknown as readonly AbiFunction[], data);
    if (!d) return unknown(to, value, data);
    const [uid, signed] = d.args as [Hex, boolean];
    if (signed !== true || size(uid) !== ORDER_UID_BYTES) return unknown(to, value, data);
    return { type: "cow_presign", settlement: to, uid: uid.toLowerCase() as Hex };
  }
  if (chain?.wxdai && same(to, chain.wxdai)) {
    const d = strictDecode(WXDAI_CALLS_ABI, data);
    if (d?.functionName === "deposit") return { type: "wxdai_deposit", value: value.toString() };
    if (d?.functionName === "withdraw" && value === BigInt(0)) {
      return { type: "wxdai_withdraw", units: (d.args[0] as bigint).toString() };
    }
  }
  if (chain?.bread && same(to, chain.bread)) {
    const d = strictDecode(BREAD_CALLS_ABI, data);
    if (d?.functionName === "mint") {
      return { type: "bread_mint", receiver: getAddress(d.args[0] as string), value: value.toString() };
    }
    if (d?.functionName === "burn" && value === BigInt(0)) {
      return { type: "bread_burn", units: (d.args[0] as bigint).toString(), receiver: getAddress(d.args[1] as string) };
    }
  }
  return decodeErc20(to, value, data) ?? unknown(to, value, data);
}

const MULTISEND_HEADER_BYTES = 85;

/** The packed calls of multiSend(bytes), only when every byte is accounted for and every operation is 0. */
function parseMultiSend(data: Hex): { to: Address; value: bigint; data: Hex }[] | null {
  const d = strictDecode(MULTI_SEND_ABI as unknown as readonly AbiFunction[], data);
  if (!d || d.functionName !== "multiSend") return null;
  const packed = d.args[0] as Hex;
  const total = size(packed);
  const calls: { to: Address; value: bigint; data: Hex }[] = [];
  let offset = 0;
  while (offset < total) {
    if (offset + MULTISEND_HEADER_BYTES > total) return null;
    if (BigInt(slice(packed, offset, offset + 1)) !== BigInt(0)) return null;
    const to = getAddress(slice(packed, offset + 1, offset + 21));
    const value = BigInt(slice(packed, offset + 21, offset + 53));
    const length = BigInt(slice(packed, offset + 53, offset + 85));
    const start = offset + MULTISEND_HEADER_BYTES;
    if (length > BigInt(total - start)) return null;
    const end = start + Number(length);
    calls.push({ to, value, data: end === start ? "0x" : slice(packed, start, end) });
    offset = end;
  }
  return calls.length > 0 ? calls : null;
}

/**
 * Decode the raw fields of a Safe transaction. Throws on fields that are not
 * well formed (no hash can be computed from them); never throws on calldata:
 * anything not recognised exactly is a call of type "unknown". A DelegateCall
 * to anything but the chain's MultiSendCallOnly, or one that is not a clean
 * batch of plain calls, decodes as one unknown call with `batch: false`.
 */
export function decodeSafeTx(raw: RawSafeTx): DecodedSafeTx {
  const v = validateRaw(raw);
  const hashes = hashesOf(v);
  const chain = verifyChain(v.chainId);
  if (v.operation === 1) {
    const ms = chain?.multiSendCallOnly;
    const inner = ms && same(v.to, ms) && v.value === BigInt(0) ? parseMultiSend(v.data) : null;
    if (!inner) return { ...hashes, batch: false, calls: [unknown(v.to, v.value, v.data)] };
    return {
      ...hashes,
      batch: true,
      calls: inner.map((c) => decodeCall(chain, v.safe, c.to, c.value, c.data)),
    };
  }
  return { ...hashes, batch: false, calls: [decodeCall(chain, v.safe, v.to, v.value, v.data)] };
}

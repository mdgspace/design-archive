// sha256 wrapper (plan §12, task 0.5).
// The plugin computes the content hash itself; the backend remains authoritative
// for dedupe decisions but never has to re-hash to get the key.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Lowercase hex sha256 of a byte array. */
export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/** Dedupe key as it appears in metadata v2: "sha256:<hex>" (plan §5.4). */
export function contentHash(bytes: Uint8Array): string {
  return `sha256:${bytesToHex(sha256(bytes))}`;
}

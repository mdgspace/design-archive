// Hash + content-hash tests (plan task 0.5). Known vectors from NIST FIPS 180-2.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex, contentHash } from "../src/hash";

const encoder = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

test("sha256Hex: empty input", () => {
  assert.equal(
    sha256Hex(bytesOf("")),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  );
});

test("sha256Hex: 'abc'", () => {
  assert.equal(
    sha256Hex(bytesOf("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
});

test("sha256Hex is lowercase hex, 64 chars", () => {
  const hex = sha256Hex(bytesOf("dez-archive"));
  assert.match(hex, /^[0-9a-f]{64}$/);
});

test("contentHash prefixes the scope", () => {
  const hash = contentHash(bytesOf("abc"));
  assert.equal(hash, `sha256:${sha256Hex(bytesOf("abc"))}`);
  assert.match(hash, /^sha256:[0-9a-f]{64}$/);
});

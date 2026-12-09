import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodePeerHeader, encodePeerHeader } from "../src/peer.ts";

const vectors = readFileSync(new URL("../../../test/fixtures/peer-frame-headers.txt", import.meta.url), "utf8").trim();

test("the peer codec agrees with the native header vectors", () => {
  for (const row of vectors.split("\n")) {
    const [name, hex] = row.split(" ");
    assert.ok(hex);
    const bytes = Buffer.from(hex, "hex");
    if (name !== "valid") {
      assert.throws(() => decodePeerHeader(bytes), RangeError, name);
      continue;
    }
    const header = decodePeerHeader(bytes);
    assert.deepEqual(header, {
      sequence: 0x0102030405060708n, request: 0x1122334455667788n, offset: 0x0102131425263738n,
      serviceNs: 11n, readNs: 22n, verifyNs: 33n, stream: 0x82345678, handle: 0x11223344,
      length: 4096, requested: 8192, error: 0, operation: 1, direction: 1,
      tag: Uint8Array.from({ length: 16 }, (_, index) => index),
    });
    assert.deepEqual(Buffer.from(encodePeerHeader(header)), bytes);
  }
});

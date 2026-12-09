import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodePeerHeader, decodePeerPath, decodePeerPathAttributes, encodePeerHeader, encodePeerPath, peerOperation } from "../src/peer.ts";
import { decodeJsonText } from "../src/validation.ts";
import { isRecord } from "../src/wire.ts";

const vectors = readFileSync(new URL("../../../test/fixtures/peer-frame-headers.txt", import.meta.url), "utf8").trim();

test("the peer codec agrees with the native header vectors", () => {
  for (const row of vectors.split("\n")) {
    const [name, hex] = row.split(" ");
    assert.ok(hex);
    const bytes = Buffer.from(hex, "hex");
    if (name !== "valid" && name !== "valid_path") {
      assert.throws(() => decodePeerHeader(bytes), RangeError, name);
      continue;
    }
    const header = decodePeerHeader(bytes);
    assert.deepEqual(header, {
      sequence: 0x0102030405060708n, request: 0x1122334455667788n, offset: 0x0102131425263738n,
      serviceNs: 11n, readNs: 22n, verifyNs: 33n, stream: 0x82345678, handle: 0x11223344,
      length: 4096, requested: 8192, error: 0, operation: name === "valid" ? peerOperation.read : peerOperation.path, direction: 1,
      tag: Uint8Array.from({ length: 16 }, (_, index) => index),
    });
    assert.deepEqual(Buffer.from(encodePeerHeader(header)), bytes);
  }
});

test("peer path flags and native decimal attribute values have one wire shape", () => {
  const args = ["/src/main", { read: true, write: true, truncate: true, append: false }];
  const body = encodePeerPath("open", args);
  assert.ok(body);
  assert.deepEqual([...body], [3, 7, 47, 115, 114, 99, 47, 109, 97, 105, 110]);
  assert.deepEqual(decodePeerPath(body), { op: "open", args });
  const raw = decodeJsonText('{"size":"128","nlink":"1","atimeMs":"0.10000000000000001","mtimeMs":"1","ctimeMs":"2"}');
  assert.ok(raw.ok);
  assert.ok(isRecord(raw.value));
  assert.deepEqual(decodePeerPathAttributes(raw.value), { size: 128, nlink: 1, atimeMs: 0.1, mtimeMs: 1, ctimeMs: 2 });
});

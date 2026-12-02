import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const [addonPath] = process.argv.slice(2);
assert.ok(addonPath, "Expected path to the compiled Metal Node addon");
const addon = createRequire(import.meta.url)(resolve(addonPath));
const codec = addon.openSource(readFileSync(new URL("./metal-codec.metal", import.meta.url), "utf8"));
const size = 65536;
const pages = [Buffer.alloc(size), Buffer.alloc(size, 0x52), Buffer.alloc(size), randomFillSync(Buffer.alloc(size))];
for (let i = 0; i < size; ++i) pages[2][i] = i % 4;
const blocks = codec.encodePages(Buffer.concat(pages));
assert.equal(blocks.at(-1), null);
for (let i = 0; i < 3; ++i) {
  assert.ok(blocks[i].length < size);
  assert.deepEqual(codec.decode(blocks[i], size), pages[i]);
}
assert.deepEqual(codec.decodePages(blocks.map((b, i) => b ?? pages[i])), Buffer.concat(pages));

// A 256-byte offset exercises matches the Metal encoder's 1/4-byte search never emits.
const prefix = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const tail = Buffer.from([6, 5, 4, 3, 2]);
let extension = size - prefix.length - tail.length - 4 - 15;
const more = [];
while (extension >= 255) { more.push(255); extension -= 255; }
const externalBlock = Buffer.concat([Buffer.from([0xff, 241]), prefix, Buffer.from([0, 1, ...more, extension, 0x50]), tail]);
const patterned = Buffer.alloc(size);
patterned.fill(prefix);
tail.copy(patterned, size - tail.length);
assert.deepEqual(codec.decode(externalBlock), patterned);

const zero = blocks[0];
for (const bad of [
  Buffer.alloc(0), Buffer.from([0]), Buffer.from([0, 0, 0]), Buffer.from([0x10, 1, 2, 0]),
  Buffer.from([255, 255, 255]), Buffer.alloc(size), zero.subarray(0, -1), Buffer.concat([zero, Buffer.from([0])]),
]) assert.throws(() => codec.decode(bad, size));
assert.throws(() => codec.decode(zero, size / 2));
assert.throws(() => codec.encode(Buffer.alloc(4)));
assert.deepEqual(codec.decode(codec.encode(pages[1])), pages[1]);
console.log("Metal LZ4 single and mixed batch roundtrips, raw fallback, malformed blocks and persistent context passed");

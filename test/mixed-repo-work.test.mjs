import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readMixedReceipt, verifyCargoEvents } from "../demos/fabric/mixed-repo-work.mjs";

const libs = [
  ["bitflags", "cecd42767d8f55e668e4002a26d1d4523cfff1eab888cde6b7e73913477c4143"],
  ["css_module_lexer", "f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174"],
  ["memchr", "630e6bea99c95f71c8e9caf99ea9b8634d1d69b2b5277ac5037e0b175ba28608"],
  ["rustc_hash", "ba07dac34625ecc93e05d2bdea9b680c1a0470fdc8e59dbec008caaa7c389b89"],
  ["smallvec", "bf31791240c13b5392b4789471612d086329a84bb11f487624592a9544ef93c7"],
];
const rows = [...libs, ["runtime.js", "c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f"],
  ["source.tar", "4a07d6866c8683aa14933af1fcf73fee44c1299903d826ff37646af8e8d41d15"]].map(row => row.join(" ")).join("\n");
const digest = createHash("sha256").update(rows + "\n").digest("hex");

test("mixed workload receipts require every reference byte hash and concurrent jobs", () => {
  const receipt = readMixedReceipt(rows + "\nCLOCK\n10\n15\n10.5\n12", digest);
  assert.equal(receipt.rspack.seconds, 5);
  assert.equal(receipt.moduleFederation.seconds, 1.5);
  assert.equal(receipt.overlapSeconds, 1.5);
  assert.throws(() => readMixedReceipt(rows + "\nCLOCK\n10 15 16 17", digest), /overlap/);
  assert.throws(() => readMixedReceipt(rows.replace("css_module_lexer", "missing") + "\nCLOCK\n10 15 11 12", digest), /pinned outputs/);
  assert.throws(() => readMixedReceipt(rows + "\nCLOCK\n10 15 11 12", "0".repeat(64)), /timed output/);
});

test("cold Cargo events must reference the five independently hashed libraries", () => {
  const filename = name => `target/debug/deps/lib${name}-123.rlib`;
  const hashes = libs.map(([name, hash]) => hash + "  " + filename(name)).join("\n");
  const events = libs.map(([name]) => ({ reason: "compiler-artifact", fresh: false,
    target: { name, kind: ["lib"] }, filenames: ["/tmp/mixed-repo/" + filename(name)],
    package_id: name === "css_module_lexer" ? "path+file:///work/rspack/crates/css-module-lexer#0.103.5" : "registry+https://index.crates.io/#" + name.replaceAll("_", "-") + "@1.0.0" }));
  const lines = events.map(event => JSON.stringify(event)).join("\n");
  verifyCargoEvents(lines, hashes);
  assert.throws(() => verifyCargoEvents(lines.replace('"fresh":false', '"fresh":true'), hashes), /cold/);
  assert.throws(() => verifyCargoEvents(lines.replace("#bitflags@", "#other@"), hashes), /wrong registry/);
  assert.throws(() => verifyCargoEvents(lines.replace("/tmp/mixed-repo/", "/previous/"), hashes), /reference/);
  assert.throws(() => verifyCargoEvents(lines.split("\n").slice(1).join("\n"), hashes), /missing/);
});

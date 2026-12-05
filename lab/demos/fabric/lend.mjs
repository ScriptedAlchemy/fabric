// Exchange a quiesced region between two hosts over the fabric transport.
// The primary lends a 5-page shared Wasm memory. The secondary borrows it,
// checks three pages, rewrites some of them and closes. The primary then
// verifies every byte, including the pages it got back.
//   node lab/demos/fabric/lend.mjs primary|secondary <base64 JSON spec>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
const spec = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
const pageSize = 65536, pages = 5;
const entry = URL.canParse(spec.manifest) ? spec.manifest : pathToFileURL(resolve(spec.manifest)).href;
const federation = createInstance({ name: `lend_${role}`, plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const { lendRegion, borrowRegion } = await federation.loadRemote("unkernel_remote/memory");
const transport = { ...spec.transport, exchange: stdioExchange() };
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
const region = Buffer.from(memory.buffer);
const page = (bytes, i) => bytes.subarray(i * pageSize, (i + 1) * pageSize);

function initial() {
  const bytes = Buffer.alloc(pages * pageSize, 0x2a);
  let state = 0x5a17c0de;
  for (let i = 2 * pageSize; i < 3 * pageSize; i += 4) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    bytes.writeUInt32LE(state >>> 0, i);
  }
  return bytes;
}
function mutate(bytes) {
  page(bytes, 1).fill(0x73);
  for (let i = 2 * pageSize; i < 3 * pageSize; i++) bytes[i] ^= 0xbd;
  bytes[3 * pageSize] = 0xf1;
}
const emit = value => process.stdout.write(`RESULT ${JSON.stringify({ trial: spec.trial, role, timeMs: Date.now(), ...value })}\n`);

if (role === "primary") {
  const expected = initial();
  expected.copy(region);
  mutate(expected);
  const { stats, receipts } = await lendRegion(memory, { transport, signal: AbortSignal.timeout(120_000) });
  assert.deepEqual(region, expected, "Lent region differs after the borrower closed");
  emit({ phase: "lend", sha256: createHash("sha256").update(region).digest("hex"), stats, receipts });
} else {
  const borrowed = await borrowRegion(memory, { transport, policy: { predictor: "off", compression: spec.compression ?? "off" } });
  const expected = initial();
  for (const i of [0, 1, 2]) assert.deepEqual(page(region, i), page(expected, i));
  mutate(region);
  const { stats, receipts } = await borrowed.close();
  emit({ phase: "borrow", stats, receipts });
}
process.exit(0);

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createKernel } from "../../third_party/unkernel/js/node.ts";

const [image = "build/unkernel-user-page-grants.wasm", storeUrl, tokenFile] = process.argv.slice(2);
const kernel = await readFile(image);
const headers = storeUrl ? { authorization: "Bearer " + (await readFile(tokenFile, "utf8")).trim() } : {};
const counts = [0, 0, 0];
let arm = false, caught, denied = false;
async function transfer(base, memory) {
  const page = () => new Uint8Array(memory.buffer, base, 4096);
  const actual = page().slice();
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const digest = sha(actual);
  assert.notEqual(digest, sha(new Uint8Array(4096)));
  const sent = await fetch(storeUrl, { method: "PUT", headers, body: actual });
  assert.equal(sent.status, 201);
  page().fill(0);
  const received = await fetch(storeUrl, { headers });
  assert.equal(received.status, 200);
  const bytes = new Uint8Array(await received.arrayBuffer());
  assert.equal(bytes.length, 4096);
  assert.equal(sha(bytes), digest);
  page().set(bytes);
  caught = { base, bytes: bytes.length, sha256: digest };
  return true;
}
const grant = (base, access, memory) => {
  assert.equal(base % 4096, 0);
  counts[access]++;
  if (denied && access === 1) return false;
  if (arm && access === 2) {
    arm = false;
    if (storeUrl) return transfer(base, memory);
    caught = { base };
    return Promise.resolve(true);
  }
  return true;
};
const vm = await createKernel({ kernel, cpus: 1, memoryMiB: 256, userPageGrant: grant, log: () => {} });
try {
  arm = true;
  const result = await vm.exec("sh", ["-ec", "head -c 16777216 /dev/zero | sha256sum"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim().split(/\s/)[0], "080acf35a507ac9849cfcba47dc2ad83e01b75663a516279c8b9d243b719643e");
  assert.ok(caught);
  assert.ok(counts.every(n => n > 0));
  denied = true;
  const command = vm.exec("uname", ["-a"]).catch(() => {});
  const exit = await vm.exited;
  assert.match(String(exit.reason), /User page grant denied/);
  await command;
  console.log(JSON.stringify({ read: counts[0], write: counts[1], execute: counts[2], grant: caught, denial: exit.reason }));
} finally {
  await vm.stop();
}

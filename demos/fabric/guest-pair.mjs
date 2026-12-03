// Independent guest kernels on two hosts. Their applications exchange bytes over the Fabric link.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadNodeRemote } from "../../federation/node.mjs";
import { openPeer } from "../../federation/fabric/transport.mjs";
import { sparkCpus, sparkTrialShape } from "./spark-cpus.mjs";
import { trialIsSparkPair } from "./trial-host.mjs";
import { stdioExchange } from "./exchange.mjs";

const [role, encoded] = process.argv.slice(2);
assert.ok(["primary", "secondary"].includes(role));
const spec = JSON.parse(Buffer.from(encoded, "base64"));
const base = pathToFileURL(resolve(spec.manifest ?? "dist/node/mf-manifest.json"));
const machine = await loadNodeRemote(base, "machine");
const exchange = stdioExchange();
const transport = { ...spec.transport, exchange };
const sparkPair = await trialIsSparkPair(spec, exchange);
if (sparkPair) sparkTrialShape(spec);
const caps = await machine.capabilities();
let coherentAdmission;
if (!caps.coherentPaging.available) {
  await assert.rejects(machine.join({ fabric: { transport } }), error => {
    coherentAdmission = { name: error.name, capability: error.capability };
    return error.name === "FabricUnavailableError" && error.capability === "coherentPaging";
  });
}
const kernel = spec.kernel ? await readFile(spec.kernel) : undefined;
const vm = await machine.boot({ kernel, ...(sparkPair && { cpus: sparkCpus }), memoryMiB: spec.memoryMiB });
let link;
try {
  const run = async (command, args, input) => {
    const result = await vm.exec(command, args, { input, timeout: 120000 });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const [bootId, online] = (await run("sh", ["-ec",
    "cat /proc/sys/kernel/random/boot_id /sys/devices/system/cpu/online"])).trim().split("\n");
  if (sparkPair) assert.equal(online, "0-19", "Each independent Spark guest must bring 20 CPUs online");
  const primary = role === "primary";
  const payload = primary ? Buffer.from(await run("sh", ["-ec", "dd if=/dev/zero bs=65536 count=4 2>/dev/null | base64"])) : undefined;
  const remote = JSON.parse(await exchange("guest-info", JSON.stringify({ bootId, size: payload?.length })));
  assert.notEqual(bootId, remote.bootId);
  link = await openPeer(role, transport, { base });
  const socket = link.paging;
  const bytes = primary ? 64 : remote.size;
  assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 1048576);
  if (primary) socket.write(payload);
  const chunks = [];
  let count = 0;
  const reader = socket.iterator({ destroyOnReturn: false });
  for await (const chunk of reader) {
    chunks.push(chunk);
    count += chunk.length;
    assert.ok(count <= bytes);
    if (count === bytes) break;
  }
  assert.equal(count, bytes);
  const received = Buffer.concat(chunks);
  const digest = primary ? createHash("sha256").update(payload).digest("hex")
    : (await run("sha256sum", [], received)).trim().split(/\s+/)[0];
  if (primary) assert.equal(received.toString(), digest);
  else socket.write(digest);
  assert.equal(await exchange("guest-verified", digest), digest);
  console.log("RESULT " + JSON.stringify({ trial: spec.trial, role, phase: "independent-guests", host: hostname(),
    bootId, online, transport: link.kind, bytes: payload?.length ?? bytes, sha256: digest, coherentAdmission }));
} finally {
  try { await link?.close(); } finally { await vm.stop(); process.stdin.destroy(); }
}

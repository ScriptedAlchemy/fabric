import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { sparkTrialShape } from "../lab/demos/fabric/spark-cpus.mjs";
import { normalizePolicy } from "../lab/federation/fabric/policy.mjs";
import { loadNodeRemote } from "../lab/federation/node.mjs";

test("federated admission rejects the peer HELLO before attaching guest RAM or starting CPUs", async t => {
  const base = pathToFileURL(join(process.env.UNKERNEL_BUILD_DIR, "node") + "/");
  const machine = await loadNodeRemote(new URL("mf-manifest.json", base), "machine");
  const server = createServer().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  async function channel() {
    const accepted = once(server, "connection");
    const local = connect(server.address().port, "127.0.0.1");
    const [remote] = await accepted;
    t.after(() => { local.destroy(); remote.destroy(); });
    return [local, remote];
  }
  const [control, peer] = await channel();
  const [paging] = await channel();
  const capabilities = { platform: "linux-arm64", hardwareModel: "DGX Spark" };
  const policy = normalizePolicy({ ownership: "off", compression: "off" });
  const kernel = await readFile(new URL("unkernel.wasm", base));
  const digest = createHash("sha256").update(kernel).digest("hex");
  const messages = [];
  let validated = false;
  peer.on("data", data => messages.push(String(data)));
  peer.write(JSON.stringify({ type: "ready", digest, host: "mock-spark", cores: 20, maxMemoryMiB: 2048, policy, capabilities }) + "\n");
  await assert.rejects(machine.boot({ kernel, cpus: 2, memoryMiB: 256, signal: AbortSignal.timeout(3000), fabric: {
    primaryCpus: 1, policy, assetBase: base, transport: { kind: "sockets", control, paging },
    attach: () => assert.fail("Attached guest RAM before checking CPUs"),
    validateCpuGrant(grant) {
      validated = true;
      assert.equal(grant.host, "mock-spark");
      assert.deepEqual(grant.capabilities, capabilities);
      sparkTrialShape(grant);
    },
  } }), /require exactly 40 vCPUs/);
  assert.ok(validated);
  assert.deepEqual(messages, []);
});

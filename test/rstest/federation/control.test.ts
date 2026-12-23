import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { adoptFrom } from "@fabric/cli/sdk";
import { fabricRemotes } from "@fabric/client";
import { loadNodeRemote } from "@fabric/client/node";
import { membershipWire } from "@fabric/contract/membership";
import { computeMembership } from "@fabric/provider/membership-service";
import { MemberStore } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { test } from "@rstest/core";
import { listenControl } from "../../../packages/cli/src/control-socket.ts";
import { dashboardControl } from "../../../packages/cli/src/dashboard.ts";
import { history } from "../../../packages/cli/src/jobs.ts";
import { unixSocketUnavailable } from "../../../packages/cli/test/support/unix-socket.ts";
import { offer, providerCapabilities } from "../../../packages/contract/test/fixtures.ts";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

// Test files that run beside this one keep images in the shared machine directory, and its size counts here.
process.env.FABRIC_MACHINE_DIR = join(process.env.FABRIC_HOME!, "control-test-machine");

async function loadControl(manifest: URL) {
  const remote = await loadNodeRemote<typeof import("unkernel_remote/control")>(manifest, "control");
  assert.ok(remote);
  return remote.openControl;
}

test.skipIf(Boolean(kernelMissing))("the HTTP control expose reads one submitter's history and disk without changing either", skipReason(kernelMissing), async t => {
  const openControl = await loadControl(remoteBuild().http);
  assert.throws(() => Reflect.apply(openControl, undefined, []), /absolute path/);
  assert.throws(() => openControl({ home: "." }), /absolute path/);
  const home = await mkdtemp(join(tmpdir(), "fabric-control-"));
  t.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const options = { home };
  const control = openControl(options);
  options.home = join(home, "other");
  assert.deepEqual(Object.keys(control).sort(), ["activity", "inspect", "jobs", "logs", "status", "storage"]);
  await assert.rejects(control.activity(), /No running Fabric provider/);
  assert.deepEqual(await control.jobs(), []);
  await assert.rejects(control.inspect("missing"), /No matching job/);
  await assert.rejects(control.logs("missing"), /No matching job/);
  assert.equal((await control.status()).name, null);
  assert.equal((await control.storage()).total, 0);
  assert.deepEqual(await readdir(home), []);

  const output = Buffer.of(0, 255, 42);
  using writer = await history(home);
  await writer.track({ program: "build", placement: "local", workload: "fixture", reason: "pinned" },
    new AbortController().signal, async job => {
      job.update({ state: "running" });
      job.output(output);
      assert.equal((await control.inspect(job.id)).state, "running");
      job.exited(7);
      return 7;
    });
  const [job] = await control.jobs();
  assert.ok(job);
  assert.equal(job.exitCode, 7);
  const prefix = job.id.slice(0, 10);
  assert.deepEqual(await control.inspect(prefix), writer.find(prefix));
  assert.deepEqual(await control.logs(prefix), output);
  const disk = await control.storage();
  assert.equal(disk.home, await realpath(home));
  assert.ok(disk.usage.some(row => row.name === "jobs.sqlite" && row.owner === "history" && row.bytes > 0));

  // Simulate a submitter that disappeared. Reading may diagnose the loss, but must not persist a repair.
  const file = join(home, "jobs.sqlite");
  using db = new DatabaseSync(file);
  db.exec("UPDATE jobs SET owner=2147483647, finished=NULL, details=json_remove(details, '$.finished')");
  const before = await readFile(file);
  assert.equal((await control.inspect(prefix)).state, "unknown");
  assert.deepEqual(await readFile(file), before);
});

const unavailable = kernelMissing || unixSocketUnavailable;
test.skipIf(Boolean(unavailable))("the disk control expose reads live capacity through the local provider without returning its enrollment", skipReason(unavailable), async t => {
  const openControl = await loadControl(remoteBuild().disk);
  const home = await mkdtemp(join(tmpdir(), "fabric-view-"));
  t.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const { id, key, cert } = await providerIdentity(home);
  const authority = await MemberStore.open(join(home, "authority.json"), id, "demo");
  await using provider = createHttpsServer({ key, cert });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const self = { id, url: `https://127.0.0.1:${address.port}` };
  const view = membershipWire.view(Buffer.from(JSON.stringify({
    capabilities: { ...providerCapabilities, id }, offer: { ...offer, provider: id },
  })));
  const membership = computeMembership({
    id, authority, address: () => self, capabilities: () => view.capabilities, offer: () => view.offer,
    verify: (token, scope) => authority.verify(token, id, scope),
  });
  let available = true;
  provider.on("request", (request, response) => {
    if (!available && request.url === "/v1/membership/view") {
      response.writeHead(503).end();
      return;
    }
    void membership.route(request, response, request.url ?? "").then(found => {
      if (!found) response.writeHead(404).end();
    }, () => response.writeHead(500).end());
  });
  const enrollment = { schema: 1, access: authority.self, seed: self, fabricName: authority.fabricName };
  await using listener = await listenControl(createServer((_, response) => response.end(JSON.stringify({ self, enrollment }))), home);

  const control = openControl({ home });
  const status = await control.status();
  assert.equal(status.name, "demo");
  // @ts-expect-error The public view excludes local enrollment data.
  assert.equal(status.enrollment, undefined);
  const [machine] = status.machines;
  assert.equal(machine?.state, "ready");
  assert.equal(machine.id, id);
  assert.equal(machine.freeSlots, offer.freeSlots);
  assert.equal(machine.freeMemoryMiB, offer.freeMemoryMiB);
  assert.deepEqual(machine.backends, ["wasm"]);
  assert.equal(machine.freeGuestBudgetMiB, offer.freeGuestBudgetMiB);

  const primary = await mkdtemp(join(tmpdir(), "fabric-primary-"));
  t.onTestFinished(() => rm(primary, { recursive: true, force: true }));
  const config = join(primary, "fleets.json");
  const allow = (provider: string) => writeFile(config, JSON.stringify({ homes: [{ home, providers: [provider] }] }), { mode: 0o600 });
  await allow(id);
  const dashboard = dashboardControl(primary, openControl({ home: primary }));
  const saved = process.env.FABRIC_HOME;
  try {
    process.env.FABRIC_HOME = primary;
    assert.deepEqual((await dashboard.status()).machines, []);
    delete process.env.FABRIC_HOME;
    const combined = await dashboard.status();
    assert.deepEqual(combined.machines, [machine]);
    assert.ok(combined.message);
    assert.ok(!JSON.stringify(combined).includes(self.url));
    await allow(providerCapabilities.id);
    assert.deepEqual((await dashboard.status()).machines, []);
  } finally {
    if (saved === undefined) delete process.env.FABRIC_HOME;
    else process.env.FABRIC_HOME = saved;
  }
  available = false;
  const [offline] = (await control.status()).machines;
  assert.equal(offline?.state, "unreachable");
  assert.equal(offline.id, id);
  assert.match(offline.why, /HTTP 503/);
  const gate = fabricRemotes({ cache: join(home, "cache"), pins: [] });
  await assert.rejects(adoptFrom(gate, id, providerCapabilities.release.artifactManifest, { home }),
    error => error instanceof Error && error.message.includes(id) && error.message.includes(offline.why));
  const data = JSON.stringify([status, offline, await control.storage()]);
  for (const secret of [authority.self.credential, authority.issue(authority.self.credential, id, "discovery"), "PRIVATE KEY", self.url]) {
    assert.ok(!data.includes(secret));
  }
});

import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { UsageError } from "../src/usage.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";

const boundary = new URL("./support/span-resources-pool.mjs", import.meta.url).href;
const { fixture } = await import(boundary);
let spanCommand;
test.before(async t => {
  const buildDir = await mkdtemp(join(tmpdir(), "fsr-build-"));
  t.after(() => rm(buildDir, { recursive: true, force: true }));
  const agent = join(buildDir, "span", "linux-arm64");
  await mkdir(agent, { recursive: true });
  await writeFile(join(agent, "fabric-span"), "test agent");
  const env = t.mock.property(process, "env", { ...process.env, UNKERNEL_BUILD_DIR: buildDir });
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return context.parentURL?.endsWith("/cli/src/fleet.ts") && specifier === "./enrollment.ts"
      ? { url: boundary, shortCircuit: true } : next(specifier, context);
  } });
  try { ({ spanCommand } = await import("../src/span.ts")); }
  finally { hooks.deregister(); env.mock.restore(); }
});

function provider(name, digit, limits, resources) {
  const id = `SHA256:${digit.repeat(64)}`;
  return { state: "ready", capabilities: { ...providerCapabilities, id, name, backends: [nativeBackend], directNetworking: true,
    limits: { ...providerCapabilities.limits, ...limits } }, offer: { ...offer, provider: id, ...resources } };
}

const small = provider("small", "1", { cores: 8, maxGuestMemoryMiB: 8192 },
  { freeCores: 12, freeMemoryMiB: 12_288, freeGuestBudgetMiB: 16_384 });
const large = provider("large", "2", { cores: 32, maxGuestMemoryMiB: 65_536 },
  { freeCores: 22, freeMemoryMiB: 49_152, freeGuestBudgetMiB: 57_344 });
const selected = ["--provider", "large", "--provider", "small", "--origin", "small"];
const run = (...flags) => spanCommand([...flags, ...selected, "--", "true"], () => assert.fail("unexpected help"));

function stubPool(t, views) {
  const schedule = t.mock.fn(async () => [{ outcome: { status: "refused", reason: { kind: "no-fit", providers: [] } } }]);
  fixture.pool = { self: small.capabilities, registry: { async refresh() {}, list: () => views }, schedule };
  return schedule;
}

async function refuses(flags, message) {
  await assert.rejects(run("--max-resources", ...flags), error => {
    assert.ok(error instanceof UsageError);
    assert.match(error.message, message);
    return true;
  });
}

test("Span submits each provider's maximum native size and keeps fixed sizes uniform", { skip: unixSocketUnavailable }, async t => {
  const home = await mkdtemp(join(tmpdir(), "fsr-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.mock.property(process, "env", { ...process.env, FABRIC_HOME: home });
  await using server = createServer(async (request, response) => {
    if (request.method === "DELETE") return response.end(JSON.stringify({ removed: true }));
    const body = await Array.fromAsync(request);
    const { name, directory, mode, allow } = JSON.parse(Buffer.concat(body).toString());
    response.end(JSON.stringify({ name, directory, mode, allow: { kind: "providers", ids: allow }, exporter: small.capabilities.id }) + "\n");
  });
  server.listen(join(home, "control.sock"));
  await once(server, "listening");
  await using report = await open(join(home, "report"), "w");
  const root = join(home, "root.tar");
  await writeFile(root, tar([{ path: "file", data: "test root" }]));
  const x86 = provider("x86", "3", {}, {});
  x86.capabilities.architecture = "amd64";
  const blocked = provider("blocked", "4", {}, {});
  blocked.capabilities.nativeAdmissionRefusal = "Work disk is full";
  const busy = provider("busy", "5", {}, { freeSlots: 0 });
  const schedule = stubPool(t, [small, large, x86, blocked, busy]);
  for (const [members, flags, sizes] of [
    [[], ["--max-resources", "--backend", "native-vm"], [[8, 8192], [22, 49_152]]],
    [selected, ["--max-resources", "--backend", "native-vm"], [[8, 8192], [22, 49_152]]],
    [selected, ["--max-resources", "--root", root], [[8, 8192], [22, 49_152]]],
    [selected, ["--backend", "native-vm", "--cpus", "4", "--memory-mib", "4096"], [[4, 4096], [4, 4096]]],
  ]) {
    schedule.mock.resetCalls();
    assert.equal(await spanCommand([...members, ...flags, "--network", "direct", "--report-fd", String(report.fd), "--", "true"],
      () => assert.fail("unexpected help")), 1);
    const jobs = schedule.mock.calls.flatMap(({ arguments: [guests] }) => guests);
    assert.equal(jobs.length, 2);
    assert.deepEqual(new Map(jobs.map(job => [job.where.id, [job.cpus, job.memoryMiB]])),
      new Map([[small.capabilities.id, sizes[0]], [large.capabilities.id, sizes[1]]]));
    for (const job of jobs) {
      assert.equal(job.backend, "native-vm");
      assert.equal(job.network, "direct");
      assert.equal(Boolean(job.root), flags.includes("--root"));
    }
  }
});

test("--max-resources requires native execution and excludes fixed size flags", async t => {
  const schedule = stubPool(t, [small, large]);
  for (const flags of [[], ["--backend", "wasm"]]) {
    await refuses(flags, /needs --backend native-vm/);
  }
  for (const flags of [["--cpus", "4"], ["--memory-mib", "4096"]]) {
    await refuses(["--backend", "native-vm", ...flags], /without --cpus or --memory-mib/);
  }
  assert.equal(schedule.mock.callCount(), 0);
});

test("--max-resources refuses the whole span if a selected provider cannot supply its guest", async t => {
  const native = ["--backend", "native-vm"];
  for (const [capabilities, resources, flags, message] of [
    [{}, { freeSlots: 0 }, native, /small has no free guest slot/],
    [{}, { freeCores: 0 }, native, /small needs at least one free core/],
    [{}, { freeMemoryMiB: 64 }, native, /small.*128 MiB/],
    [{}, { freeGuestBudgetMiB: undefined }, native, /small.*available guest RAM/],
    [{ backends: providerCapabilities.backends }, {}, ["--image", "fixture:latest"], /small cannot boot an ARM64 native VM guest/],
    [{ directNetworking: undefined }, {}, [...native, "--network", "direct"], /small does not advertise direct networking/],
    [{ nativeNetworkRefusal: "Fixture native network refusal" }, {}, [...native, "--network", "direct"], /small: Fixture native network refusal/],
  ]) {
    const schedule = stubPool(t, [large, { ...small, capabilities: { ...small.capabilities, ...capabilities }, offer: { ...small.offer, ...resources } }]);
    await refuses(flags, message);
    assert.equal(schedule.mock.callCount(), 0);
  }
});

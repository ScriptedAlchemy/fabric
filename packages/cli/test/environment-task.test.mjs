import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import { parsePublishedReleases } from "@fabric/contract";
import { UsageError } from "../src/usage.ts";

const publisher = "SHA256:" + "a".repeat(64);
const provider = "SHA256:" + "b".repeat(64);
const digest = contents => createHash("sha256").update(contents).digest("hex");
const fixture = { provider, reads: [], advertised: [], manifest: Buffer.alloc(0) };
globalThis.fabricEnvironmentTaskFixture = fixture;

const boundaries = {
  "./enrollment.ts": 'export const discoverMembership = async () => ({ registry: { list: () => fixture.advertised, target: id => ({ id }) }, self: { id: fixture.provider } });',
  "@fabric/provider/provider-identity": 'export const providerIdentity = async () => ({ id: fixture.provider }); export const fabricHome = () => "/fake-fabric-home";',
  "@fabric/client/release/peer": 'export const peerRelease = (_sessions, target, digest) => ({ digest, async read(path) { fixture.reads.push([target.id, path]); if (path !== "artifact-manifest.json") throw new Error("No remote code available"); return fixture.manifest; } });',
};
const source = new URL("../src/", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  if ((context.parentURL === source + "sdk-capabilities.ts" || context.parentURL === source + "remote-origin.ts") &&
      Object.hasOwn(boundaries, specifier)) {
    const contents = "const fixture = globalThis.fabricEnvironmentTaskFixture; " + boundaries[specifier];
    return { url: "data:text/javascript," + encodeURIComponent(contents), shortCircuit: true };
  }
  return next(specifier, context);
} });
after(() => { hooks.deregister(); delete globalThis.fabricEnvironmentTaskFixture; });
const { environmentTask, parseTaskSource } = await import("../src/environment-task.ts");

function publish(tasks, { manifestPublisher = publisher } = {}) {
  const capabilities = Object.fromEntries(Object.entries(tasks).map(([name, task]) => [name, { expose: "./" + name, contract: 1, task }]));
  const entry = "throw new Error('loaded')";
  fixture.manifest = Buffer.from(JSON.stringify({ schema: 1, publisher: manifestPublisher,
    files: [{ path: "remoteEntry.js", sha256: digest(entry), bytes: Buffer.byteLength(entry) }], kernels: [], capabilities }));
  const artifactManifest = digest(fixture.manifest);
  advertise([{ publisher, artifactManifest, capabilities }]);
  fixture.reads = [];
  return { artifactManifest, capabilities, pin: publisher + "@" + artifactManifest };
}

function advertise(releases) {
  const parsed = parsePublishedReleases(releases);
  assert.ok(parsed.ok);
  fixture.advertised = [{ state: "ready", capabilities: { id: provider, name: "fixture", publishedReleases: parsed.value } }];
}

test("a task source stores an exact name and a single complete release pin", () => {
  const pin = publisher + "@" + "1".repeat(64);
  const source = { name: "Repo.test-1", pin };
  assert.deepEqual(parseTaskSource(source), source);
  for (const invalid of [null, { name: source.name }, { ...source, publisher }, { ...source, name: "../test" },
    { ...source, pin: [pin] }, { ...source, pin: pin + "@more" }, { ...source, pin: publisher + "@short" }]) {
    assert.throws(() => parseTaskSource(invalid), UsageError);
  }
});

test("task environments use sealed listing metadata without requesting executable files", async t => {
  const image = "example.org/tools:current";
  const { pin } = publish({
    "repo.test": { image, description: "Compile the project", inputs: { mode: "string" },
      requires: ["arm", "host=linux"], cpus: 4, memoryMiB: 512, files: "project" },
    "repo.wasm": { execution: "guest", requires: ["wasm"], cpus: 2, memoryMiB: 256 },
    "repo.span": { execution: "span", cpus: 2, memoryMiB: 256 },
  });
  assert.deepEqual(await environmentTask("repo.test", pin, t.signal), {
    placement: "fleet", image, backend: "native-vm", requires: ["arm64", "host=linux"], cpus: 4, memoryMiB: 512,
    files: "project", task: { name: "repo.test", pin },
  });
  assert.deepEqual(await environmentTask("repo.wasm", pin, t.signal), {
    placement: "fleet", backend: "wasm", requires: ["wasm"], cpus: 2, memoryMiB: 256, task: { name: "repo.wasm", pin },
  });
  assert.deepEqual(await environmentTask("repo.span", pin, t.signal), {
    placement: "span", cpus: 2, memoryMiB: 256, task: { name: "repo.span", pin },
  });
  assert.deepEqual(fixture.reads, Array.from({ length: 3 }, () => [provider, "artifact-manifest.json"]));
});

test("task environments require an explicit pin matching both the advertised publisher and digest", async t => {
  const { pin, artifactManifest } = publish({ "repo.test": {} });
  t.mock.property(process, "env", { ...process.env, FABRIC_PIN: pin });
  await assert.rejects(environmentTask("repo.test", undefined, t.signal), /one explicit --pin/);
  await assert.rejects(environmentTask("repo.test", pin + "@extra", t.signal), /one explicit --pin/);
  await assert.rejects(environmentTask("repo.test", publisher + "@" + "0".repeat(64), t.signal), /No approved provider/);
  await assert.rejects(environmentTask("repo.test", provider + "@" + artifactManifest, t.signal), /No approved provider/);
  await assert.rejects(environmentTask("repo.missing", pin, t.signal), /No approved provider/);
  const cancelled = new Error("Cancelled by the caller");
  await assert.rejects(environmentTask("repo.test", pin, AbortSignal.abort(cancelled)), error => error === cancelled);
  assert.deepEqual(fixture.reads, []);
});

test("a matching advertisement still needs exact sealed metadata", async t => {
  const tasks = { "repo.test": { cpus: 2 } };
  const { pin: wrongPublisher } = publish(tasks, { manifestPublisher: provider });
  await assert.rejects(environmentTask("repo.test", wrongPublisher, t.signal), { kind: "untrusted-publisher" });
  const { pin, artifactManifest, capabilities } = publish(tasks);
  advertise([{ publisher, artifactManifest, capabilities: { "repo.test": { ...capabilities["repo.test"], task: { cpus: 8 } } } }]);
  await assert.rejects(environmentTask("repo.test", pin, t.signal), { kind: "invalid-manifest" });
  advertise([{ publisher, artifactManifest, capabilities }]);
  fixture.manifest = Buffer.concat([fixture.manifest, Buffer.from("\n")]);
  await assert.rejects(environmentTask("repo.test", pin, t.signal), { kind: "digest-mismatch" });
});

test("task environments reject host tasks and incompatible guest requirements", async t => {
  const { pin } = publish({
    "repo.host": { execution: "workspace", requires: ["cuda"] },
    "repo.span": { execution: "span", requires: ["native"] },
    "repo.image": { image: "tools", requires: ["wasm"] },
    "repo.arch": { requires: ["x64"] },
    "repo.archWasm": { requires: ["arm", "wasm"] },
    "repo.conflict": { requires: ["host=linux", "host=macos"] },
    "repo.nativeMemory": { image: "tools", memoryMiB: 64 },
    "repo.wasmMemory": { requires: ["wasm"], memoryMiB: 4096 },
    "repo.wasmCpu": { requires: ["wasm"], cpus: 8, memoryMiB: 64 },
  });
  for (const [name, message] of [
    ["host", /Host workspace tasks/], ["span", /cannot set single-guest requirements/], ["image", /requires a native VM/],
    ["arch", /Persistent native guests need ARM64/], ["archWasm", /Incompatible requirements/], ["conflict", /Incompatible requirements/],
    ["nativeMemory", /native guest needs at least/], ["wasmMemory", /Wasm guest takes at most/], ["wasmCpu", /Wasm guest needs/],
  ]) await assert.rejects(environmentTask("repo." + name, pin, t.signal), { constructor: UsageError, message });
});

import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtempDisposable, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parsePublishedReleases } from "@fabric/contract";
import { UsageError } from "../src/usage.ts";

const execute = promisify(execFile);
const checkout = new URL("../../../", import.meta.url);
const tsc = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
const publisher = "SHA256:" + "a".repeat(64);
const caller = "SHA256:" + "b".repeat(64);
const digest = contents => createHash("sha256").update(contents).digest("hex");
const fixture = { views: [], reads: [], manifest: Buffer.alloc(0), caller };
globalThis.fabricBindgenFixture = fixture;

const source = new URL("../src/", import.meta.url).href;
const boundaries = {
  "bindgen.ts:./enrollment.ts": `import { workspaceOwners } from ${JSON.stringify(import.meta.resolve("@fabric/contract"))};
    export const discoverMembership = async () => ({
      registry: { list: () => fixture.views, owners: () => workspaceOwners(fixture.views), target: id => ({ id }) },
      self: { id: fixture.caller },
    });`,
  "remote-origin.ts:@fabric/provider/provider-identity": `export const providerIdentity = async () => ({ id: fixture.caller });
    export const fabricHome = () => { throw new Error("Pass a private home"); };`,
  "remote-origin.ts:@fabric/client/release/peer": `export const peerRelease = (_sessions, target, digest) => ({ digest, async read(path) {
    fixture.reads.push([target.id, path]);
    if (path !== "artifact-manifest.json") throw new Error("Executable reads are forbidden in this fixture");
    return fixture.manifest;
  } });`,
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(source)) {
    const contents = boundaries[context.parentURL.slice(source.length) + ":" + specifier];
    if (contents) return { url: "data:text/javascript," + encodeURIComponent("const fixture = globalThis.fabricBindgenFixture; " + contents), shortCircuit: true };
  }
  return next(specifier, context);
} });
after(() => { hooks.deregister(); delete globalThis.fabricBindgenFixture; });
const { bindgenCommand } = await import("../src/bindgen.ts");

const report = {
  id: "counter.report",
  contract: 2,
  verbs: [{
    name: "read-item",
    description: "Read \"quoted\" data.\u2028Second line.",
    input: { type: "object", properties: { "x/y\"?": { enum: ["main", "extra"] }, ["__proto__"]: { type: "boolean" } },
      required: ["x/y\"?", "__proto__"] },
    output: { type: "array", items: { type: "integer", nullable: true } },
  }],
};
const catalog = {
  "repo.shell-1": { expose: "./workspace", contract: 1, task: { execution: "workspace", requires: ["host=linux"], inputs: { "dry-run": "boolean", limit: "integer" } } },
  "repo.test": { expose: "./project", contract: 1, task: { files: "project", inputs: { mode: "string" } } },
  "repo.echo": { expose: "./echo", contract: 1, task: {} },
  [report.id]: { expose: "./report", contract: report.contract, descriptor: report },
};
const publisherId = "SHA256:" + "c".repeat(64);

function advertise(releases = []) {
  const parsed = parsePublishedReleases(releases);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  function ready(id, name, workspaces, publishedReleases) {
    return { state: "ready", capabilities: { id: "SHA256:" + id.repeat(64), name, workspaces, publishedReleases } };
  }
  fixture.views = [
    ready("e", "owner", ["project", "shared"]),
    ready("c", "publisher", ["shared"], parsed.value),
    ready("f", "duplicate", []),
    { state: "unreachable", id: "SHA256:" + "0".repeat(64), name: "offline", workspaces: ["offline", "claimed"] },
    ready("d", "duplicate", ["claimed"]),
  ];
}

function published(capabilities, { manifestPublisher = publisher, advertisedCapabilities = capabilities } = {}) {
  const entry = "throw new Error('publisher was evaluated')";
  fixture.manifest = Buffer.from(JSON.stringify({ schema: 1, publisher: manifestPublisher, kernels: [], capabilities,
    files: [{ path: "remoteEntry.js", sha256: digest(entry), bytes: Buffer.byteLength(entry) }] }));
  const artifactManifest = digest(fixture.manifest);
  advertise([{ publisher, artifactManifest, capabilities: advertisedCapabilities }]);
  fixture.reads = [];
  return publisher + "@" + artifactManifest;
}

async function consumer(t) {
  const directory = await mkdtempDisposable(join(tmpdir(), "fabric-bindgen-"));
  t.after(directory.remove);
  await symlink(fileURLToPath(new URL("node_modules", checkout)), join(directory.path, "node_modules"), "dir");
  await writeFile(join(directory.path, "package.json"), '{"type":"module"}');
  const output = join(directory.path, "fabric.generated.ts");
  const run = (...args) => bindgenCommand(["--out", output, ...args], t.signal, directory.path);
  return { directory: directory.path, output, run };
}

test("bindings use the sealed pin and preserve stale, foreign, and linked files during check", async t => {
  const { directory, output, run } = await consumer(t);
  const pin = published(catalog);
  await assert.rejects(run("--pin", pin, "--check"), /Bindings are missing/);
  assert.deepEqual((await readdir(directory)).sort(), ["node_modules", "package.json"]);
  await run("--pin", pin);
  const bytes = await readFile(output);
  const original = await lstat(output, { bigint: true });
  const { contracts, providerNames, workspaceNames, releasePin } = await import(pathToFileURL(output));
  assert.ok(contracts[report.id].accepts(report));
  const value = { 'x/y"?': "main", ["__proto__"]: true };
  assert.deepEqual(contracts[report.id].verbs["read-item"].input.decode(value, "invalid-input"), value);
  assert.deepEqual(providerNames, ["owner", "publisher"]);
  assert.deepEqual(workspaceNames, ["project"]);
  assert.equal(releasePin.publisher + "@" + releasePin.artifactManifest, pin);

  fixture.views.reverse();
  await run("--pin", pin, "--check");
  await run("--pin", pin);
  assert.deepEqual(await readFile(output), bytes);
  assert.equal((await lstat(output, { bigint: true })).ino, original.ino);
  assert.deepEqual(fixture.reads, Array.from({ length: 4 }, () => [publisherId, "artifact-manifest.json"]));

  await assert.rejects(run("--check"), /Bindings are stale/);
  assert.deepEqual(await readFile(output), bytes);
  await run();
  const discovered = await import(pathToFileURL(output).href + "?names-only");
  assert.deepEqual(discovered.providerNames, providerNames);
  assert.deepEqual(discovered.workspaceNames, workspaceNames);
  assert.deepEqual(discovered.contracts, {});
  assert.equal(discovered.releasePin, undefined);
  assert.equal(fixture.reads.length, 4);

  await writeFile(output, "export const unrelated = true;\n");
  await assert.rejects(run("--pin", pin), /Binding output belongs to another file/);
  assert.equal(await readFile(output, "utf8"), "export const unrelated = true;\n");
  const link = join(directory, "linked.ts");
  await symlink(output, link);
  await assert.rejects(bindgenCommand(["--out", link], t.signal, directory), /Binding output is a symbolic link/);
  assert.equal(await readFile(output, "utf8"), "export const unrelated = true;\n");
  await assert.rejects(run("--pin", pin, "--pin", pin), UsageError);
});

test("bindings refuse tampered manifests, substituted descriptors and unrepresentable fields", async t => {
  const { output, run } = await consumer(t);
  const pin = published(catalog, { manifestPublisher: caller });
  await assert.rejects(run("--pin", pin), { kind: "untrusted-publisher" });
  const intact = published(catalog);
  await assert.rejects(run("--pin", publisher + "@" + "0".repeat(64)), { kind: "untrusted-publisher" });
  fixture.manifest = Buffer.concat([fixture.manifest, Buffer.from("\n")]);
  await assert.rejects(run("--pin", intact), { kind: "digest-mismatch" });

  const modifiedReport = { ...report, verbs: [{ ...report.verbs[0], output: { type: "boolean" } }] };
  const substituted = { ...catalog, [report.id]: { ...catalog[report.id], descriptor: modifiedReport } };
  await assert.rejects(run("--pin", published(catalog, { advertisedCapabilities: substituted })), { kind: "invalid-manifest" });
  const malformed = { ...catalog, [report.id]: { ...catalog[report.id], descriptor: { ...report, id: "other.report" } } };
  await assert.rejects(run("--pin", published(malformed, { advertisedCapabilities: catalog })), { kind: "invalid-manifest" });
  for (const name of ["stream", "info", "local", "detach"]) {
    const reserved = { ...report, verbs: [{ ...report.verbs[0], name }] };
    await assert.rejects(run("--pin", published({ [report.id]: { ...catalog[report.id], descriptor: reserved } })), /verb name is reserved/);
  }
  const optionalField = { ...report, verbs: [{ ...report.verbs[0], input: { ...report.verbs[0].input, required: [] } }] };
  const unsupported = { [report.id]: { ...catalog[report.id], descriptor: optionalField } };
  await assert.rejects(run("--pin", published(unsupported)), /Object fields must match the required list/);
  await assert.rejects(lstat(output), { code: "ENOENT" });
});

test("a strict TypeScript consumer gets literal tasks, grants, provider and workspace names, and typed service verbs", async t => {
  const { directory, run } = await consumer(t);
  const parallel = { ...report, verbs: [...report.verbs, { name: "changes", description: "Read changes", stream: true,
    input: { type: "boolean" }, output: { type: "integer" } }] };
  await run("--pin", published({ ...catalog, [report.id]: { ...catalog[report.id], descriptor: parallel } }));
  await bindgenCommand(["--out", join(directory, "names.ts")], t.signal, directory);
  await writeFile(join(directory, "consumer.ts"), `
import { contracts, createFabric, releasePin } from "./fabric.generated.ts";
import { createFabric as createNamesOnly } from "./names.ts";

await using fabric = createFabric();
await fabric.call("repo.shell-1", { "dry-run": true, limit: 3 }, { workspace: "project", from: "publisher" });
await fabric.tasks["repo.test"]({ mode: "fast" }, { project: "." });
await fabric.tasks["repo.echo"](["hello"]);
await fabric.plan("true", [], { placement: { on: "owner" } });
const env = await fabric.environments.create("new", { from: "/snapshot", on: "owner" });
await env.check("true", [], { on: "publisher" });
type Load = Parameters<typeof fabric.capabilities.load>;
const load: Load = ["counter.report", 2, { from: "owner" }];
// @ts-expect-error The contract version must match the capability
const wrongVersion: Load = ["counter.report", 1];
// @ts-expect-error Unknown capability
const absent: Load = ["counter.absent", 2];
const pin = \`\${releasePin.publisher}@\${releasePin.artifactManifest}\` as const;
await fabric.environments.create("job", { fromTask: { name: "repo.echo", pin } });
// @ts-expect-error A host workspace task cannot create a guest environment
await fabric.environments.create("invalid", { fromTask: { name: "repo.shell-1", pin } });
await using services = await fabric.services("publisher", "host");
const report = await services.attach("counter", contracts["counter.report"], releasePin.artifactManifest);
const values: readonly (number | null)[] = await report["read-item"]({ 'x/y"?': "main", ["__proto__"]: true });
const changes: AsyncIterable<number> = report.changes(true);
await using namesOnly = createNamesOnly();
await namesOnly.plan("true", [], { placement: { on: "owner" } });

// @ts-expect-error Unknown task
await fabric.call("repo.missing", [], {});
// @ts-expect-error Wrong input type
await fabric.call("repo.shell-1", { "dry-run": true, limit: "3" }, { workspace: "project" });
// @ts-expect-error Missing workspace grant
await fabric.tasks["repo.shell-1"]({ "dry-run": false, limit: 3 });
// @ts-expect-error Ambiguous workspace
await fabric.call("repo.shell-1", { "dry-run": false, limit: 3 }, { workspace: "shared" });
// @ts-expect-error Project grant must be explicit
await fabric.tasks["repo.test"]({ mode: "fast" }, {});
// @ts-expect-error No workspace grant on a guest task
await fabric.call("repo.echo", [], { workspace: "project" });
// @ts-expect-error Ambiguous provider alias
await fabric.call("repo.echo", [], { from: "duplicate" });
// @ts-expect-error Unreachable provider alias
await fabric.session({ providers: ["offline"] });
// @ts-expect-error Unknown provider for services
await fabric.services("absent", "host");
// @ts-expect-error Unknown provider for environment checks
await env.check("true", [], { on: "absent" });
// @ts-expect-error Unknown service verb
await report.reset();
// @ts-expect-error Unsupported enum value
await report["read-item"]({ 'x/y"?': "wrong", ["__proto__"]: true });
// @ts-expect-error Wrong stream item type
const wrong: AsyncIterable<string> = report.changes(true);
// @ts-expect-error A generated client only accepts its embedded pin
createFabric({ releases: { pins: [releasePin] } });
// @ts-expect-error A names-only client has no tasks
await namesOnly.call("repo.echo", []);
`);
  await writeFile(join(directory, "tsconfig.json"), JSON.stringify({
    extends: fileURLToPath(new URL("tsconfig.base.json", checkout)),
    compilerOptions: { noEmit: true, emitDeclarationOnly: false, skipLibCheck: true, lib: ["ES2025", "ESNext.Disposable", "DOM"] },
    files: ["consumer.ts"],
  }));
  try {
    await execute(process.execPath, [tsc, "--pretty", "false", "-p", "tsconfig.json"], { cwd: directory });
  } catch (error) {
    assert.fail(error.stdout || error.stderr || error.message);
  }
});

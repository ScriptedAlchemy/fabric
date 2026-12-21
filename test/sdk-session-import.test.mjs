import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createRsbuild } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { RELEASE_NAME_PLACEHOLDER } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { capability } from "@fabric/application/contract";
import { sessionHostModule } from "../packages/cli/src/build-dir.ts";
import { inspectContainerImage, prepareImageArchive } from "../packages/cli/src/container-image.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { createFabric } from "../packages/cli/src/sdk.ts";
import { sessionReleases } from "../packages/cli/src/sdk-session.ts";
import { stagingPath } from "../packages/cli/src/staging.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { CI } from "./fixtures/session-application-contract.mjs";

const image = "docker.io/library/node:26.13.1-bookworm-slim";
const publisher = `SHA256:${"a".repeat(64)}`;
const platform = process.arch === "x64" ? "linux/amd64" : "linux/arm64";
const native = !needsFederationBuild && !unixSocketUnavailable && await checkNative();
let skip = needsFederationBuild || unixSocketUnavailable || (!native?.available && "needs a native guest");
if (!skip) {
  try {
    const inspect = (...flags) => execFileSync("docker", ["image", "inspect", ...flags, "--format", "{{.Os}}/{{.Architecture}}", image],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (inspect() !== platform && inspect("--platform", platform) !== platform) throw new Error("wrong platform");
  }
  catch { skip = `needs a local ${platform} Docker image ${image}`; }
}

async function seal(directory, asset) {
  await writeFile(join(directory, "label.txt"), asset);
  const { digest } = await sealRelease(directory, { publisher, kernels: [],
    capabilities: { [CI.id]: { expose: "./ci", contract: CI.version, descriptor: CI.descriptor } } });
  return { publisher, artifactManifest: digest };
}

async function buildRelease(local) {
  const build = await createRsbuild({ rsbuildConfig: {
    source: { entry: {} },
    server: { cors: { origin: "http://localhost" } },
    environments: { node: {
      output: { target: "node", module: false, cleanDistPath: true, distPath: { root: local } },
      plugins: [pluginModuleFederation({
        name: RELEASE_NAME_PLACEHOLDER, filename: "remoteEntry.js", manifest: true, dts: false,
        exposes: { "./ci": join(import.meta.dirname, "fixtures/session-application.mjs") },
      }, { environment: "node", target: "node" })],
    } },
  } });
  await build.build();
}

test("the bundled session host keeps application I/O separate and imports the original configuration", {
  skip: !existsSync(sessionHostModule) && "needs the standalone session host build", timeout: 45_000,
}, async t => {
  const work = await mkdtemp(join(tmpdir(), "fabric-session-host-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const local = join(work, "local"), tampered = join(work, "tampered");
  const staging = Promise.withResolvers();
  let launches = 0, diagnostics = "";
  let tamper = false;
  await buildRelease(local);
  await cp(local, tampered, { recursive: true });
  const pin = await seal(local, "session asset");
  const bad = await seal(tampered, "changed after staging");
  const release = pin.artifactManifest;
  const session = sessionReleases(work, work, { pins: [pin, bad], directories: { [release]: local, [bad.artifactManifest]: tampered } })({
    path: work, applicationPath: work,
    async withApplicationFiles(write) {
      await staging.promise;
      const manifest = await write(work, t.signal);
      if (tamper) {
        await writeFile(join(work, bad.artifactManifest, "remoteEntry.js"), "throw Error('unverified entry ran');");
      }
      return manifest;
    },
    async runHost(command, args, { stdin, onStdout, onStderr, signal }) {
      if (++launches === 1) return { exitCode: 9 };
      // Supply private scratch in place of the guest's /span-local.
      const child = spawn(command, [...args, work], { cwd: work });
      const stop = () => child.kill();
      signal.addEventListener("abort", stop, { once: true });
      Readable.from(stdin).pipe(child.stdin);
      child.stderr.on("data", bytes => { diagnostics += bytes; onStderr(bytes); });
      child.stdout.on("data", bytes => {
        try { onStdout(bytes); } catch (error) { diagnostics += error.message; stop(); }
      });
      const [exitCode] = await once(child, "close");
      signal.removeEventListener("abort", stop);
      return { exitCode };
    },
  });
  try {
    const configuration = { target: { branch: "first" } };
    const importing = session.import(CI, { release, configuration });
    configuration.target.branch = "second";
    staging.resolve();
    await assert.rejects(importing, /Guest application host ended: exit 9/);
    configuration.target.branch = "first";
    const retrying = session.import(CI, { release, configuration });
    configuration.target.branch = "second";
    const first = await retrying;
    await assert.rejects(session.import(CI, { release, configuration: { target: NaN } }), /JSON value/);
    const mismatch = capability(CI.id, CI.version, { branch: CI.verbs.branch });
    await assert.rejects(session.import(mismatch, { release }), /descriptor does not match/);
    tamper = true;
    await assert.rejects(session.import(CI, { release: bad.artifactManifest }), /does not match the artifact manifest/);
    const second = await session.import(CI, { release, configuration });
    assert.equal(await first.branch(null), "first");
    assert.equal(await second.branch(null), "second");
    for await (const event of first.events(null)) { assert.equal(event, 1); break; }
    await second.close();
    assert.equal(await first.build("still connected"), "still connected");
    assert.equal(launches, 2);
    await assert.rejects(first.crash(null), /Guest application host ended: exit 71/);
    await assert.rejects(session.import(CI, { release }), /Guest application host ended: exit 71/);
    assert.equal(launches, 2);
  } finally {
    staging.resolve();
    await session.close();
  }
  assert.match(diagnostics, /application output/);
  assert.match(diagnostics, /child output/);
});

test("available SDK sessions run pinned imports in one resident native guest", { skip, timeout: 240_000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), "fabric-sdk-import-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const local = join(work, "local"), published = join(work, "published"), tampered = join(work, "tampered");
  await buildRelease(local);
  await cp(local, published, { recursive: true });
  await cp(local, tampered, { recursive: true });
  const pin = await seal(local, "local asset");
  const peer = await seal(published, "published asset");
  const bad = await seal(tampered, "bad asset");
  await writeFile(join(tampered, "remoteEntry.js"), "throw Error('tampered');");

  await using fleet = await startLoopbackFleet(t.signal, ["--max-jobs", "1", "--memory-budget-mib", "2048", "--memory-floor-mib", "0",
    "--work-disk-mib", "2048", "--publish-release", published]);
  await using fabric = createFabric({ home: fleet.home, project: work, releases: {
    pins: [pin, peer, bad], directories: { [pin.artifactManifest]: "local", [bad.artifactManifest]: tampered },
  } });
  const { machines: [offer] } = await fabric.status();
  assert.equal(offer?.state, "ready", JSON.stringify(offer));
  if (!offer.freeSlots && offer.unavailable.some(backend => backend.why.includes("memory pressure"))) {
    t.skip("host memory pressure prevented test guest admission");
    return;
  }
  assert.equal(offer.freeSlots, 1, JSON.stringify(offer));
  const before = globalThis.__fabricSessionEvaluations;
  const diagnostics = [];
  await using span = await fabric.session({ resources: "available", image, platform, signal: t.signal,
    onDiagnostic: (_, message) => diagnostics.push(message) }).catch(error => {
    throw new Error(diagnostics.join("") || error.message, { cause: error });
  });
  assert.equal(span.members[0].cpus, Math.min(offer.freeCores, offer.cores, platform === "linux/amd64" ? 64 : Infinity));
  assert.ok(span.workspace);
  // The guest kernel and the image's own Node must both run the requested instruction set.
  const isa = await span.run("node", ["-p", "require('os').machine() + ' ' + process.arch"]);
  assert.equal(isa.stdout, platform === "linux/amd64" ? "x86_64 x64\n" : "aarch64 arm64\n", isa.stderr);
  await assert.rejects(span.import(CI, { release: "0".repeat(64) }), /pinned release digest/);
  await assert.rejects(span.import(CI, { release: bad.artifactManifest }), /does not match the artifact manifest/);
  const wrong = capability(CI.id, 1, CI.verbs);
  await assert.rejects(span.import(wrong, { release: pin.artifactManifest }), /contract version 1/);
  const [ci, other] = await Promise.all([span.import(CI, { release: pin.artifactManifest }), span.import(CI, { release: peer.artifactManifest })]);
  assert.equal(ci.info.release, pin.artifactManifest);
  assert.equal(other.info.release, peer.artifactManifest);
  assert.equal(await ci.branch(null), "default");
  const first = await ci.identity(null);
  const second = await other.identity(null);
  const boot = await span.run("cat", ["/proc/sys/kernel/random/boot_id"]);
  assert.equal(boot.exitCode, 0, boot.stderr);
  assert.deepEqual({ ...first }, { platform: "linux", boot: boot.stdout.trim(), pid: second.pid, workspace: span.workspace, asset: "local asset" });
  assert.deepEqual({ ...second }, { ...first, asset: "published asset" });
  assert.equal(globalThis.__fabricSessionEvaluations, before);
  assert.equal(await ci.build("output from guest"), "output from guest");
  assert.equal((await span.run("cat", ["output"])).stdout, "output from guest");
  await assert.rejects(ci.fail(null), /fixture build failed/);
  for await (const item of ci.events(null)) { assert.equal(item, 1); break; }
  // Cancelling a stream does not wait for the guest's generator to finish its cleanup.
  assert.equal((await span.run("sh", ["-ec", "until test -s stream-returned; do sleep .05; done; cat stream-returned"], { signal: AbortSignal.timeout(10_000) })).stdout, "yes");
  const abort = new AbortController();
  const waiting = ci.wait(null, { signal: abort.signal });
  const cancelled = assert.rejects(waiting, /cancelled by caller/);
  assert.equal((await span.run("sh", ["-ec", "until test -f waiting; do sleep .05; done"], { signal: AbortSignal.timeout(10_000) })).exitCode, 0);
  abort.abort(new Error("cancelled by caller"));
  await cancelled;
  assert.equal((await span.run("sh", ["-ec", "until test -s cancelled; do sleep .05; done; cat cancelled"], { signal: AbortSignal.timeout(10_000) })).stdout, "yes");
  await other.close();
  assert.equal((await span.run("cat", ["service-closed"])).stdout, "yes");
  assert.equal((await ci.identity(null)).pid, first.pid);

  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.equal(report.members[0].backend.kind, "native-vm");
  assert.equal(report.records.filter(record => record.argv0 === "/bin/sh").length, 1);
  await assert.rejects(ci.identity(null));
  await assert.rejects(span.import(CI, { release: pin.artifactManifest }), /session closed/);
  assert.deepEqual(await readdir(stagingPath(fleet.home, "span")), []);
  assert.equal((await fabric.status()).machines[0].freeSlots, 1);

  const container = await inspectContainerImage(image, platform, t.signal);
  await using prepared = await prepareImageArchive(container, t.signal, fleet.home);
  assert.equal(prepared.cache, "hit");
  await using fresh = await fabric.session({ resources: "available", root: prepared.archive, platform, signal: t.signal });
  assert.equal((await fresh.run("sh", ["-ec", "test ! -e output"])).exitCode, 0);
  const crashing = await fresh.import(CI, { release: pin.artifactManifest });
  assert.equal(await crashing.branch(null), "default");
  await assert.rejects(crashing.crash(null), /Guest application host ended: exit 71/);
  await assert.rejects(fresh.import(CI, { release: pin.artifactManifest }), /Guest application host ended: exit 71/);
  assert.equal((await fresh.run("true")).exitCode, 0);
  const failed = await fresh.close();
  assert.equal(failed.records.filter(record => record.argv0 === "/bin/sh").length, 1);
  assert.deepEqual(await readdir(stagingPath(fleet.home, "span")), []);
});

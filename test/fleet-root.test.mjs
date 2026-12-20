import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import { guestRootHeader } from "@fabric/contract";
import { pinnedRequest, readMembershipBody } from "@fabric/contract/membership-tls";
import { placeFleetJob } from "@fabric/client/provider-pool";
import { inspectRootArchive } from "@fabric/guest/root-image";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { guestAdmissionMs } from "../packages/cli/src/usage.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { discoverMembership, enrolledPool } from "../packages/cli/src/enrollment.ts";
import { rootArchitecture } from "../packages/cli/src/fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { busyboxRoot, cpioFile, tar } from "./root-tar.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";
import { jobReceipt } from "./job-receipt.mjs";

const needsBuild = unixSocketUnavailable || needsFederationBuild;
const native = await checkNative();
const rootPath = (cluster, name) => join(cluster.directory, name, "fleet-roots");

const guest = (root, where = { kind: "any" }) =>
  ({ command: "tool", isolation: "guest", where, root, cpus: 1, memoryMiB: 512 });

async function waitForReleasedSlot(registry, id, signal) {
  while (true) {
    signal.throwIfAborted();
    await registry.refresh();
    const view = registry.list().find(view => view.capabilities?.id === id);
    if (view.offer.freeSlots === view.capabilities.limits.capacitySlots) return;
    await sleep(50, undefined, { signal });
  }
}

test("a root's architecture selects its providers, and a choice between several platforms is refused", () => {
  const view = (letter, name, architecture) => {
    const id = `SHA256:${letter.repeat(64)}`;
    return { state: "ready", capabilities: { id, name, architecture, backends: [{ kind: "wasm" }, { kind: "native-vm" }],
      limits: { cores: 8, capacitySlots: 8, maxGuestMemoryMiB: 8192 } },
    offer: { provider: id, freeCores: 8, freeSlots: 8, freeMemoryMiB: 8192, freeGuestBudgetMiB: 8192, at: 0 } };
  };
  const alpha = view("a", "alpha", "arm64"), beta = view("b", "beta", "amd64");
  const job = { isolation: "guest", where: { kind: "any" }, command: "true", memoryMiB: 512, architecture: "amd64" };
  assert.equal(placeFleetJob(job, [alpha, beta])?.view, beta);
  assert.equal(placeFleetJob(job, [alpha]), undefined);
  assert.equal(placeFleetJob({ ...job, where: { kind: "provider", id: alpha.capabilities.id } }, [alpha, beta]), undefined);
  assert.equal(placeFleetJob({ ...job, architecture: "arm64" }, [alpha, beta])?.view, alpha);

  assert.equal(rootArchitecture([alpha], undefined, "image app"), "arm64");
  assert.equal(rootArchitecture([alpha, beta], "amd64", "image app"), "amd64");
  assert.throws(() => rootArchitecture([alpha, beta], undefined, "image app"),
    /Choose a platform for image app with --platform\. Ready native VM providers run linux\/amd64 on beta; linux\/arm64 on alpha\.$/);
  assert.throws(() => rootArchitecture([alpha], "amd64", "image app"),
    /No ready provider runs linux\/amd64 native VM guests for image app\. Ready native VM providers run linux\/arm64 on alpha\.$/);
  assert.throws(() => rootArchitecture([], undefined, "image app"), /No ready provider runs native VM guests, which image app needs\.$/);
});

test("fleet root uploads once, prefers the holder and runs from the read-only root", {
  skip: needsBuild || (native.available ? false : native.reason), timeout: 180_000,
}, async t => {
  await using cluster = await startLoopbackFleet(t.signal);
  await cluster.join("fleet-2");
  const archive = join(cluster.directory, "first.tar"), second = join(cluster.directory, "second.tar");
  const initramfs = gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz")));
  const bytes = busyboxRoot(cpioFile(initramfs, "bin/busybox"));
  await writeFile(archive, bytes);
  await writeFile(second, bytes);
  const root = await inspectRootArchive(archive, t.signal);

  const first = await cluster.run(["run", "--no-project", "--preset", "fleet", "--root", archive, "--cpus", "2", "--memory-mib", "512",
    "--cwd", "/work", "--env", "CI=yes", "--user", "dev", "--timeout", "20s", "--",
    "sh", "-c", 'echo "$CI $(id -u) $HOME $PWD"; nproc; touch /work/overlay-write']);
  assert.equal(first.stdout, "yes 1000 /home/dev /work\n2\n");
  const readReceipt = ({ stderr }) => jobReceipt(cluster.home, stderr);
  const cold = readReceipt(first);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.match(first.stderr, /Preparing guest root · isolated network · 900s admission deadline/);
  assert.equal(cold.backend.kind, "native-vm");
  assert.equal(root.sha256, digest);
  assert.equal(cold.root.sha256, digest);
  assert.equal(cold.root.cache, "miss");
  assert.ok(cold.root.buildMs > 0);
  assert.deepEqual(cold.transfers.find(transfer => transfer.kind === "root"),
    { kind: "root", protocol: "tls", links: [{ sender: "127.0.0.1", receiver: "127.0.0.1" }] });
  assert.match(first.stderr, new RegExp(`received ${bytes.length} root archive bytes`));

  assert.equal((await readdir(join(cluster.home, "root-digests"))).length, 1);
  const pool = await enrolledPool(cluster.home);
  await pool.registry.refresh();
  const offers = pool.registry.list();
  assert.equal(offers.length, 2);
  assert.ok(offers.every(view => view.state === "ready"));
  const holder = offers.find(view => view.capabilities.id === cold.provider.id);
  const other = offers.find(view => view !== holder);
  assert.deepEqual(holder.offer.roots.cached, [digest]);
  assert.deepEqual(other.offer.roots.cached, []);
  // Compare cache locality with enough idle CPU on both providers.
  const ranked = [
    { ...holder, offer: { ...holder.offer, freeSlots: 1, hostCpuPercent: 0 } },
    { ...other, offer: { ...other.offer, hostCpuPercent: 0 } },
  ];
  assert.equal(placeFleetJob(guest(root), ranked)?.view.capabilities.id, cold.provider.id);
  const tooLarge = { ...root, archiveBytes: 64 * 2 ** 30, imageBytes: 64 * 2 ** 30 };
  assert.equal(placeFleetJob(guest(tooLarge, { kind: "provider", id: other.capabilities.id }), ranked), undefined);

  // Cache reuse and cancellation need the warmed image even if the host load changes.
  const target = { kind: "provider", id: cold.provider.id };
  const warm = await cluster.run(["run", "--no-project", "--on", cold.provider.name, "--root", second, "--", "sh", "-c",
    "test ! -e /work/overlay-write && tool"]);
  assert.equal(warm.stdout, "tool ran\n");
  assert.doesNotMatch(warm.stderr, /received .*root archive bytes/);
  assert.equal(readReceipt(warm).provider.id, cold.provider.id);
  assert.deepEqual(readReceipt(warm).root, { sha256: digest, cache: "hit" });
  assert.deepEqual(readReceipt(warm).transfers.map(transfer => transfer.kind), ["job"]);
  const prepared = ["run", "--no-project", "--on", cold.provider.name, "--root", second, "--"];
  await assert.rejects(cluster.run([...prepared, "/usr/local/bin/missing-tool"]),
    error => error.code === 127 && /Check PATH.*fabric image build/.test(error.stderr));
  await assert.rejects(cluster.run([...prepared, "sh", "-c", "echo 'fabric: sh: command not found' >&2; exit 127"]),
    error => error.code === 127 && !error.stderr.includes("fabric image build"));
  await pool.registry.refresh();
  for (const view of pool.registry.list()) {
    assert.deepEqual(view.offer.roots.cached, view.capabilities.id === cold.provider.id ? [digest] : []);
  }

  // A caller with a different build-space estimate still identifies the existing image by digest.
  const [verified] = await pool.schedule([guest({ ...root, imageBytes: root.imageBytes + 4096 }, target)], {
    signal: t.signal, rootArchive() { assert.fail("a warm provider must not request the body"); },
  });
  assert.equal(verified.outcome.status, "done", JSON.stringify(verified));
  assert.equal(verified.outcome.receipt.root.cache, "hit");

  const abort = new AbortController();
  const stopped = new Error("caller cancelled the root guest");
  const cancelled = pool.schedule([{ ...guest(root, target), command: "sleep", args: ["30"] }], {
    signal: AbortSignal.any([t.signal, abort.signal]),
    rootArchive() { assert.fail("a warm provider must not request the body"); },
    onEvent(_index, event) { if (event.type === "booted") abort.abort(stopped); },
  });
  await assert.rejects(cancelled, error => error === stopped);
  await waitForReleasedSlot(pool.registry, cold.provider.id, t.signal);
});

test("pinned root upload refuses wrong length and digest and removes an interrupted upload", {
  skip: needsBuild || (native.available ? false : native.reason), timeout: 60_000,
}, async t => {
  await using cluster = await startLoopbackFleet(t.signal);
  const { registry, client } = await discoverMembership(cluster.home);
  await registry.refresh();
  const [view] = registry.list();
  const id = view.capabilities.id;
  const target = registry.target(id);
  const grant = await client.grant(id, "guest-jobs");
  const archive = join(cluster.directory, "root.tar");
  const bytes = tar([{ path: "contents", data: "root\n" }]);
  await writeFile(archive, bytes);
  const root = await inspectRootArchive(archive, t.signal);
  const stage = (descriptor, body, signal = t.signal, length = root.archiveBytes) =>
    pinnedRequest(target, `/v1/guest-roots/${id}/${randomUUID()}`, { method: "PUT", signal,
      headers: { authorization: `Bearer ${grant}`, expect: "100-continue", "content-type": "application/octet-stream",
        [guestRootHeader]: JSON.stringify(descriptor), "content-length": length },
      body,
    });
  const wrongLength = await stage(root, () => assert.fail("a wrong length must be refused before sending"), t.signal, root.archiveBytes - 1);
  assert.equal(wrongLength.statusCode, 400);
  assert.match((await readMembershipBody(wrongLength, 4096)).toString(), /exact binary Content-Length/);

  const tight = { ...root, imageBytes: 64 * 2 ** 30 };
  const tooLarge = await stage(tight, () => assert.fail("insufficient disk must be refused before sending"));
  assert.equal(tooLarge.statusCode, 429);
  assert.match((await readMembershipBody(tooLarge, 4096)).toString(), /needs .* bytes of disk space/);
  const wrongDigest = await stage({ ...root, sha256: "0".repeat(64) }, () => Readable.from([bytes]));
  assert.equal(wrongDigest.statusCode, 400);
  assert.match((await readMembershipBody(wrongDigest, 4096)).toString(), /SHA-256 does not match/);
  assert.deepEqual(await readdir(rootPath(cluster, "fleet-1")), []);

  const interrupt = new AbortController();
  const uploading = Promise.withResolvers();
  const signal = AbortSignal.any([t.signal, interrupt.signal]);
  const interrupted = stage(root, () => Readable.from((async function* () {
    yield bytes.subarray(0, 1024);
    uploading.resolve();
    await sleep(30_000, undefined, { signal });
  })()), signal);
  const rejected = assert.rejects(interrupted);
  await uploading.promise;
  interrupt.abort();
  await rejected;
  await waitForReleasedSlot(registry, id, t.signal);
  assert.deepEqual(await readdir(rootPath(cluster, "fleet-1")), []);
});

test("fabric run --preset fleet --root refuses a Wasm-only provider", {
  skip: needsBuild, timeout: 60_000,
}, async t => {
  const previous = process.env.FABRIC_NATIVE_IMAGE_DIR;
  let cluster;
  try {
    process.env.FABRIC_NATIVE_IMAGE_DIR = join(import.meta.dirname, "missing-native-image");
    cluster = await startLoopbackFleet(t.signal);
  } finally {
    if (previous === undefined) delete process.env.FABRIC_NATIVE_IMAGE_DIR;
    else process.env.FABRIC_NATIVE_IMAGE_DIR = previous;
  }
  await using fleet = cluster;
  const archive = join(fleet.directory, "root.tar");
  await writeFile(archive, tar([{ path: "contents", data: "root\n" }]));
  // The scheduler reports an incompatible offer at queue expiry. Let it try placement once
  // before advancing only the submitting CLI's clock on the next offer.
  const clock = join(fleet.directory, "queue-clock.mjs");
  await writeFile(clock, `
    import { subscribe } from "node:diagnostics_channel";
    const now = performance.now.bind(performance);
    let offers = 0;
    subscribe("http.client.response.finish", ({ request, response }) => {
      if (request.path === "/v1/membership/view" && response.statusCode === 200 && ++offers === 2) {
        performance.now = () => now() + ${guestAdmissionMs(true)};
      }
    });
  `);
  await assert.rejects(promisify(execFile)(process.execPath,
    ["--import", clock, mainModule, "run", "--no-project", "--preset", "fleet", "--root", archive, "--", "true"],
    { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal }),
    { code: 1, stdout: "", stderr: /No native-vm backend/ });
  assert.equal(existsSync(rootPath(fleet, "fleet-1")), false);
});

test("a cached root cannot outrank the requested RAM or another pending reservation", () => {
  const root = { sha256: "a".repeat(64), archiveBytes: 2048, imageBytes: 4096 };
  const job = { ...guest(root), memoryMiB: 16384 };
  const member = (id, freeMemoryMiB, cached) => ({ state: "ready",
    capabilities: { id, limits: { cores: 8, maxGuestMemoryMiB: 65536 }, backends: [{ kind: "native-vm" }] },
    offer: { freeSlots: 3, freeCores: 8, freeMemoryMiB, freeGuestBudgetMiB: 65536, roots: { cached, stagingBytes: 6144 } } });
  const cold = member("cold", 24576, []);
  const warm = member("warm", 12000, [root.sha256]);
  const first = placeFleetJob(job, [warm, cold]);
  assert.equal(first.view, cold);
  assert.equal(placeFleetJob(job, [warm, cold], [{ ...first, provider: "cold" }]), undefined);
  assert.equal(placeFleetJob(job, [member("free", 16384, [])]).memoryMiB, 16384);
});

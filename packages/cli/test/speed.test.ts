import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { validateRecord } from "@fabric/bench";
import { formatSpeedReport, minimumFreeMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import type { SpeedRecord, SpeedRow } from "@fabric/bench/speed";
import { mainModule } from "../src/build-dir.ts";
import { keepWriting, measureSpeedHost, resourceRefusal, unmeasured } from "../src/speed-host.ts";
import { receiveSpeedSocket, serveSpeedSocket, wholeStream } from "../src/speed-socket.ts";
import { unixSocketUnavailable } from "./support/unix-socket.ts";
import { needsFederationBuild } from "../../../test/built-checkout.mjs";

const exec = promisify(execFile);
const id = "1".repeat(64);
const provider = { identity: { id, platform: "linux", architecture: "arm64", hardwareModel: "fixture", cores: 2 },
  name: "member", load: { loadAverage: [0, 0, 0] as const }, backends: ["wasm"] };
const host = { id, kernel: "1.2.3", pageSize: 4096, swapUsedMiB: 0, availableMiB: 20480, freeMiB: 51200 };
const row: SpeedRow = { id: "copy", status: "measured", host: id, resource: "copy", path: "host", bytes: 1024,
  unit: "MiB/s", value: 100, doesNotShow: "Concurrent requesters." };
const record: SpeedRecord = {
  schema: 2, mode: "speed", startedAt: new Date().toISOString(), scope: "fixture", method: ["fixture"],
  doesNotShow: ["hardware rates"], network: "local-socket", providers: [provider, { ...provider, name: "peer" }],
  kernels: [], sizeMiB: 1, hosts: [host], measurements: [row],
};

test("speed schema labels physical hosts, checks ceilings and refuses numeric skips", () => {
  assert.deepEqual(validateRecord(record), []);
  assert.match(formatSpeedReport(record), /local-socket/);
  assert.match(validateRecord({ ...record, network: "hardware" }).join(), /provider identities/);
  assert.match(validateRecord({ ...record, hosts: [{ ...host, pageSize: 0 }] }).join(), /page size/);
  assert.match(validateRecord({ ...record, hosts: [host, host] }).join(), /unique physical/);
  const validate = (change: unknown) => validateRecord({ ...record, measurements: [row, change] }).join();
  const derived = { ...row, id: "guest", value: 60, ceiling: { id: "copy", percent: 60 } };
  assert.equal(validate(derived), "");
  assert.match(validate({ ...derived, ceiling: { id: "copy", percent: 61 } }), /incorrect ceiling/);
  assert.equal(validate({ ...row, id: "check", independent: { tool: "perf bench", value: 50, differencePercent: 100,
    reason: "Memory copy implementation differs." } }), "");
  assert.match(validate({ ...row, id: "check", independent: { tool: "perf bench", value: 50, differencePercent: 100 } }), /reason/);
  assert.match(validate({ ...derived, host: "2".repeat(64) }), /unknown physical host/);
  assert.match(validate({ ...derived, status: "skipped", reason: "unavailable" }), /positive value or a reason/);
  assert.match(validate({ id: "missing", status: "skipped", resource: "network", path: "rdma", doesNotShow: "latency" }), /reason/);
});

test("speed preflight refuses unsafe memory and disk, including before scratch creation", async () => {
  assert.match(resourceRefusal({ availableMiB: minimumMemoryMiB - 1, freeMiB: minimumFreeMiB }) ?? "", /20 GiB/);
  assert.match(resourceRefusal({ availableMiB: minimumMemoryMiB, freeMiB: minimumFreeMiB - 1 }) ?? "", /50 GiB/);
  assert.equal(resourceRefusal({ availableMiB: minimumMemoryMiB, freeMiB: minimumFreeMiB }), undefined);
  // A phase refused at the floor while the run is under way is skipped with that reason. Any other error is a failure.
  const refusal = resourceRefusal({ availableMiB: minimumMemoryMiB - 1, freeMiB: minimumFreeMiB }) ?? "";
  assert.deepEqual(unmeasured(new Error(refusal)), { status: "skipped", reason: refusal });
  assert.deepEqual(unmeasured(new Error("spawn node ENOENT")), { status: "failed", reason: "spawn node ENOENT" });
  const dir = await mkdtemp(join(tmpdir(), "speed-test-"));
  try {
    await assert.rejects(measureSpeedHost(id, 1, AbortSignal.abort(), dir), /AbortError|Needs 20 GiB|Needs 50 GiB/);
    assert.deepEqual(await readdir(dir), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a disk write stops at its size or its time, so a busy disk gives a lower rate and not a failed row", () => {
  // A quiet disk reaches the size: seven more 256 MiB chunks after the first, then stop at 2048.
  assert.equal(keepWriting(256, 2048, 135), true);
  assert.equal(keepWriting(2048, 2048, 1_080), false);
  // Measured on 2026-12-08: the Acer's disk wrote 27 MiB/s under other work. Two chunks take 19 seconds, a third starts,
  // and nothing starts after 20 seconds.
  assert.equal(keepWriting(512, 2048, 19_000), true);
  assert.equal(keepWriting(768, 2048, 28_400), false);
  // A size under one chunk is written once.
  assert.equal(keepWriting(1, 1, 5), false);
});

test("a socket stream stops at its size or when the receiver's time is spent, and only a cut stream fails", async () => {
  const mib = 1024 * 1024;
  assert.equal(wholeStream(64 * mib, 64 * mib), true);
  assert.equal(wholeStream(3 * mib, 64 * mib), true, "a sender that stopped after three whole chunks");
  assert.equal(wholeStream(3 * mib + 1, 64 * mib), false, "a stream cut inside a chunk");
  assert.equal(wholeStream(0, 64 * mib), false);
  assert.equal(wholeStream(65 * mib, 64 * mib), false);

  // With no time at all, the receiver asks the sender to stop at once. The stream ends on a whole chunk.
  // The request and the stop then often arrive as one chunk, which the sender has to read as a request and a stop.
  const controller = new AbortController();
  const ready = Promise.withResolvers<{ port: number; secret: string }>();
  const bytes = 256 * mib;
  const served = serveSpeedSocket({ local: "127.0.0.1", peer: "127.0.0.1", tls: false, bytes }, controller.signal, ready.resolve);
  try {
    const { port, secret } = await ready.promise;
    const result = await receiveSpeedSocket({ local: "127.0.0.1", peer: "127.0.0.1", port, secret, bytes, budgetMs: 0 }, controller.signal);
    assert.ok(wholeStream(result.bytes, bytes), `received ${result.bytes} bytes`);
    assert.ok(result.ms > 0);
    await served;
  } finally {
    controller.abort();
    await served.catch(() => {});
  }
});

test("tiny speed mode records enrolled Wasm and transport work, and removes its loopback providers", {
  skip: unixSocketUnavailable || needsFederationBuild, timeout: 180_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "speed-loopback-"));
  const scratch = join(dir, "scratch");
  const home = join(dir, "home");
  const out = join(dir, "results");
  try {
    await mkdir(scratch);
    const result = await exec(process.execPath, [mainModule, "bench", "speed", "--size-mib", "1", "--local-providers", "2", "--out", out, "--json"],
      { env: { ...process.env, TMPDIR: scratch, FABRIC_HOME: home }, timeout: 170_000, signal: t.signal, maxBuffer: 1024 * 1024 })
      .catch(error => {
        if (error.code === 3 && typeof error.stdout === "string") return { stdout: error.stdout };
        // Exit 1 means a measurement failed. Name it, so the cause is in the test output and not in a deleted record.
        if (error.code === 1 && typeof error.stdout === "string" && error.stdout.trim()) {
          const failed = (JSON.parse(error.stdout) as SpeedRecord).measurements.flatMap(row => row.status === "failed" ? [`${row.id}: ${row.reason}`] : []);
          throw new Error(`Speed measurements failed: ${failed.join("; ")}`, { cause: error });
        }
        throw error;
      });
    const actual = JSON.parse(result.stdout) as SpeedRecord;
    assert.deepEqual(validateRecord(actual), []);
    assert.equal(actual.network, "local-socket");
    assert.equal(actual.hosts.length, 1);
    assert.equal(actual.providers.length, 2);
    assert.equal(actual.sizeMiB, 1);
    assert.equal((await readdir(out)).length, 1);
    assert.deepEqual(await readdir(join(home, "staging", "speed-bench")), [], "the loopback providers' directory under the caller's home is removed");
    assert.deepEqual(await readdir(scratch), [], "and nothing was left in the ambient temporary directory");
    const measured = actual.measurements.filter(row => row.status === "measured");
    // The mode refuses a phase when this machine has under 20 GiB of memory or 50 GiB of disk free at that moment.
    // A busy machine can cross that line before or part-way through, so the rows a refusal removes are required only without one.
    const refused = actual.measurements.some(row => row.status === "skipped" && /Needs (20|50) GiB/.test(row.reason));
    if (!measured.length) assert.ok(refused);
    if (!refused) {
      assert.ok(actual.kernels.length);
      assert.ok(measured.some(row => row.path === "host" && row.resource === "sha256"));
      assert.ok(measured.some(row => row.path === "Wasm mounted export (pinned TLS)" && row.ceiling));
      assert.ok(measured.some(row => row.path === "Fabric pinned TLS" && row.link?.kind === "local-socket"));
      assert.ok(actual.measurements.some(row => row.status === "skipped" && row.reason.startsWith("needs RDMA")));
      if (process.platform === "darwin") assert.ok(actual.measurements.some(row => row.status === "skipped" && row.reason.startsWith("needs KVM")));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

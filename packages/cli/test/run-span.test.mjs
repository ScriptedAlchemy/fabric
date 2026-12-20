import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { distributedMembers, spanGuest, spanMissingCommand } from "../src/fleet.ts";
import { parseRunArgs, vitestHistory } from "../src/run.ts";
import { openFleetSpan } from "../src/span.ts";
import { UsageError } from "../src/usage.ts";

test("--span runs bare pnpm test across the fleet with the current project", () => {
  const live = parseRunArgs(["--span", "--", "pnpm", "test"]);
  assert.equal(live.project, ".");
  assert.equal(live.preset, "fleet");
  assert.equal(live.distributed, true);
  assert.equal(live.span, true);
  assert.equal(live.target, undefined);
  assert.deepEqual(live.request.command, ["pnpm", "test"]);
  assert.equal(parseRunArgs(["--span", "corepack", "pnpm", "test"]).project, ".");
  assert.equal(parseRunArgs(["--span", "--project", "app", "--", "pnpm", "test"]).project, "app");

  const prepared = parseRunArgs(["--span", "--no-project", "--root", "td.tar", "--cwd", "/td/dashboard", "--memory-mib", "16384", "--", "pnpm", "test"]);
  assert.equal(prepared.project, undefined);
  assert.equal(prepared.request.root, "td.tar");
  assert.equal(prepared.request.cwd, "/td/dashboard");
  assert.equal(prepared.request.size.memoryMiB, 16384);
});

test("--span refuses other commands, input, mounts, control overrides and other placements", () => {
  for (const args of [
    ["--span", "--", "pnpm", "test", "--watch"], ["--span", "--", "npm", "test"], ["--span", "--", "pnpm", "run", "test"],
    ["--span", "--stdin", "--", "pnpm", "test"], ["--span", "--mount", "data:/data", "--", "pnpm", "test"],
    ["--span", "--env", "VITEST_POOL=forks", "--", "pnpm", "test"], ["--span", "--env", "FABRIC_SPAN=local", "--", "pnpm", "test"],
    ...["NODE_OPTIONS", "CI", "TMPDIR"].map(key => ["--span", "--env", key + "=x", "pnpm", "test"]),
    ["--span", "--no-project", "--", "pnpm", "test"],
    ["--span", "--distributed", "--", "pnpm", "test"], ["--span", "--on", "a", "--", "pnpm", "test"], ["--span", "--auto", "pnpm", "test"],
  ]) assert.throws(() => parseRunArgs(args), UsageError, args.join(" "));
  assert.deepEqual(parseRunArgs(["--span", "--env", "DATABASE_URL=x", "--", "pnpm", "test"]).request.env, { DATABASE_URL: "x" });
});

test("other run commands keep their placement", () => {
  assert.throws(() => parseRunArgs(["--", "pnpm", "test"]), UsageError);
  const distributed = parseRunArgs(["--distributed", "--project", ".", "--", "pnpm", "test", "--watch"]);
  assert.equal(distributed.distributed, true);
  assert.equal(distributed.span, false);
  assert.equal(parseRunArgs(["--no-project", "true"]).span, false);
});

test("--span keeps only ready native members with room, including a too-small Mac at 16384 MiB", () => {
  const member = (name, memory, platform = "linux-arm64") => {
    const id = "SHA256:" + name[0].repeat(64);
    return { state: "ready", capabilities: { ...providerCapabilities, name, id, platform, backends: [...providerCapabilities.backends, nativeBackend],
      limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: memory } },
    offer: { ...offer, provider: id, freeMemoryMiB: memory, freeGuestBudgetMiB: memory, roots: { cached: [digest], stagingBytes: 0 } } };
  };
  const gb10a = member("gb10-a", 65536);
  const gb10b = member("gb10-b", 65536);
  const mac = member("mac", 8192, "darwin-arm64");
  const wasm = member("wasm", 65536);
  wasm.capabilities.backends = providerCapabilities.backends;
  const size = { cpus: 4, memoryMiB: 16384 };
  assert.deepEqual(distributedMembers([mac, gb10b, wasm, gb10a], size, "native-vm", undefined, "--span").map(view => view.capabilities.name), ["gb10-a", "gb10-b"]);
  assert.throws(() => distributedMembers([mac, gb10a], size, "native-vm", undefined, "--span"), /1 of 2 qualify; mac cannot admit it now/);
});

test("--span discards stale timings after a failed matching workload", () => {
  const timings = files => files.map(file => ({ file, ms: 10 }));
  const job = (workload, state, finished, files) => ({ id: String(finished), workload, state, started: 0, finished, program: "pnpm",
    placement: "a", reason: "", ...(files && { vitest: { timings: timings(files), passed: 1, skipped: 0, digest: "d" } }) });
  const jobs = [job("w", "failed", 40, ["fail.test.ts"]), job("other", "succeeded", 30, ["other.test.ts"]),
    job("w", "succeeded", 20, ["new.test.ts"]), job("w", "succeeded", 10, ["old.test.ts"])];
  assert.deepEqual(vitestHistory(jobs, "w"), []);
  assert.deepEqual(vitestHistory(jobs.slice(1), "w"), timings(["new.test.ts"]));
  assert.deepEqual(vitestHistory([job("w", "succeeded", 50), ...jobs], "w"), []);
  assert.deepEqual(vitestHistory(jobs, "none"), []);
});

test("distributed roots skip busy, short and unstaged members before exporting the project", () => {
  const args = parseRunArgs(["--project", ".", "--distributed", "--requires", "host=linux", "--memory-mib", "16384", "--root", "dev.tar", "--", "sh"]);
  assert.equal(args.needs.platform, "linux");
  assert.equal(args.distributed, true);
  const size = { cpus: 4, memoryMiB: 16384 };
  const root = { sha256: digest, archiveBytes: 2048, imageBytes: 4096 };
  const member = (name, patch = {}) => ({
    state: "ready", capabilities: { ...providerCapabilities, name, backends: [nativeBackend],
      limits: { ...providerCapabilities.limits, maxGuestMemoryMiB: 32768 } },
    offer: { ...offer, freeMemoryMiB: 16384, freeGuestBudgetMiB: 32768,
      roots: { cached: [digest], stagingBytes: 0 }, ...patch },
  });
  const a = member("alpha");
  const b = member("beta", { roots: { cached: [], stagingBytes: 6144 } });
  const short = member("short", { freeMemoryMiB: 16383 });
  const select = ready => distributedMembers(ready, size, "native-vm", root);
  assert.deepEqual(select([short, b, member("busy", { freeSlots: 0 }), member("cpu", { freeCores: 3 }),
    member("reserved", { freeGuestBudgetMiB: 8192 }), member("disk", { roots: { cached: [], stagingBytes: 6143 } }), a]), [a, b]);
  assert.throws(() => select([short, b]), /--distributed needs two ready providers.*short cannot admit/);
});

test("stock native Span needs no root store and image selection excludes incompatible hosts", () => {
  const native = (name, architecture = "arm64") => ({
    state: "ready", capabilities: { ...providerCapabilities, name, architecture, backends: [nativeBackend] },
    offer: { ...offer, roots: undefined },
  });
  const a = native("alpha"), b = native("beta");
  assert.deepEqual(distributedMembers([a, b], {}, "native-vm"), [a, b]);
  assert.throws(() => distributedMembers([a], {}, "native-vm", undefined, "--span"), /--span needs two ready native providers/);
  const x86 = native("other", "amd64");
  for (const member of [a, b, x86]) member.offer.roots = { cached: [], stagingBytes: 6144 };
  assert.deepEqual(distributedMembers([x86, b, a], {}, "native-vm", undefined, "--span", true), [a, b]);
  assert.equal(spanGuest({ command: ["true"], root: "dev.tar", size: {} }, [a, b]).size.memoryMiB, undefined);
});

test("the Span missing executable diagnostic survives any split and ignores unrelated output", () => {
  const message = Buffer.from("fabric-span: /usr/bin/tool: no such file or directory\n");
  for (let i = 0; i <= message.length; i++) {
    const match = spanMissingCommand("/usr/bin/tool");
    match.observe(message.subarray(0, i));
    match.observe(message.subarray(i));
    assert.ok(match.complete());
    match.observe(Buffer.from("more output"));
    assert.ok(!match.complete());
  }
});

test("Span startup and its member queue share the deadline left after preparation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 17_000;
  t.mock.method(performance, "now", () => now);
  const provider = { id: providerCapabilities.id, name: "member" };
  const submissions = [];
  const fleet = { async schedule(_, { signal, deadlineAt }) {
    submissions.push(deadlineAt);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return { outcome: { status: "killed", signal: 9 } };
  } };
  const open = () => openFleetSpan(fleet, { agent: new Uint8Array(1), wasmOnly: new Set() }, [provider], provider.id,
    { size: {} }, { mounts: [], deadlineAt: 30_000, backend: "native-vm" }, { signal: t.signal }, {});
  const span = await open();
  const ready = span.ready();
  now = 30_000;
  t.mock.timers.tick(13_000);
  assert.match((await ready).error, /of its 13\.0 s startup deadline/);
  await span.close();
  await assert.rejects(open(), /Admission deadline elapsed before guest submission/);
  assert.deepEqual(submissions, [30_000]);
});

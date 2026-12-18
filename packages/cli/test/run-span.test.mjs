import assert from "node:assert/strict";
import test from "node:test";
import { digest, nativeBackend, offer, providerCapabilities } from "../../contract/test/fixtures.ts";
import { vitestMembers } from "../src/fleet.ts";
import { parseRunArgs, vitestHistory } from "../src/run.ts";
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
  assert.deepEqual(vitestMembers([mac, gb10b, wasm, gb10a], size).map(view => view.capabilities.name), ["gb10-a", "gb10-b"]);
  assert.throws(() => vitestMembers([mac, gb10a], size), /1 of 2 qualify; mac cannot admit it now/);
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

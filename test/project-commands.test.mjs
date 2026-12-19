import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { mainModule, version } from "../packages/cli/src/build-dir.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const execute = promisify(execFile);
const size = ["--cpus", "1", "--memory-mib", "256"];

test("project jobs capture receipts, actual files, binary logs and network selection", { skip: needsFederationBuild }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "input"), "hello");
  const cli = (...args) => execute(process.execPath, [mainModule, ...args], {
    cwd: project, env: { ...process.env, FABRIC_HOME: home, FABRIC_NATIVE_IMAGE_DIR: join(root, "empty") }, signal: t.signal,
  });
  const { stdout, stderr } = await cli("run", "--local", ...size, "--env", "SECRET=test-unique", "sh", "-ec",
    "cat input > output; cat /proc/net/dev");
  assert.match(stdout, /lo:/);
  assert.doesNotMatch(stdout, /eth0:/);
  assert.equal(await readFile(join(project, "output"), "utf8"), "hello");
  const [first] = JSON.parse((await cli("ps", "--json")).stdout);
  assert.equal(first.state, "succeeded");
  assert.equal(first.receipt.job, first.id);
  assert.equal(first.resources[0].cpus, 1);
  assert.equal(first.resources[0].execMs, first.receipt.timings.execMs);
  assert.match((await cli("explain", first.id)).stdout, /1 vCPU.*MiB.*ms executing/);
  assert.ok(stderr.includes(first.id));
  assert.doesNotMatch((await cli("inspect", first.id)).stdout, /test-unique/);
  assert.equal((await cli("logs", first.id)).stdout, stdout);
  const plan = await cli("run", "--auto", "--dry-run", "--json", ...size, "--env", "SECRET=test-unique", "sh", "-ec",
    "cat input > output; cat /proc/net/dev");
  assert.equal(JSON.parse(plan.stdout).mode, "local");
  assert.match(JSON.parse(plan.stdout).reason, /No local provider/);
  assert.doesNotMatch(plan.stdout, /test-unique/);
  assert.equal(JSON.parse((await cli("ps", "--json")).stdout).length, 1);
  const direct = await cli("run", "--network", "direct", ...size, "cat", "/proc/net/dev");
  assert.match(direct.stdout, /eth0:/);
  const [networked] = JSON.parse((await cli("ps", "--json")).stdout);
  assert.equal(networked.receipt.network, "direct");
  assert.equal(networked.receipt.backend.kind, "wasm");
  await assert.rejects(cli("run", "--on", "other", "--network", "direct", "true"), /No running Fabric provider/);
  await assert.rejects(cli("run", "--preset", "portable", ...size, "sh", "-c", "exit 7"), { code: 7 });
  assert.equal(JSON.parse((await cli("ps", "--json")).stdout)[0].exitCode, 7);
});

test("opted-in fleet, Span and named commands see only the network they requested", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal, ["--allow-guest-network"]);
  await fleet.join("fleet-2");
  const flags = ["--no-project", ...size, "--network", "direct"];
  const probe = "ls /sys/class/net";
  const optedIn = output => assert.match(output, /^(?!lo$)[a-z][a-z0-9]+$/m);
  const status = JSON.parse((await fleet.run(["status", "--json"])).stdout);
  assert.ok(status.machines.every(machine => machine.directNetworking === true));
  const named = await fleet.run(["run", "--on", "fleet-2", ...flags, "sh", "-ec", probe]);
  optedIn(named.stdout);
  const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(job.receipt.network, "direct");
  const distributed = await fleet.run(["run", "--distributed", ...flags, "sh", "-ec",
    `FABRIC_SPAN=local ${probe}; echo split; FABRIC_SPAN=remote /bin/ls /sys/class/net </dev/null`]);
  const parts = distributed.stdout.split("split\n");
  assert.equal(parts.length, 2);
  parts.forEach(optedIn);
  const [span] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(span.distribution.successfulRemoteProcesses, 1);
  assert.ok(span.receipt.members.length >= 2);
  assert.ok(span.receipt.members.every(member => member.network === "direct"));
  await using client = createFabric({ home: fleet.home });
  const env = await client.environments.create("online", { network: "direct", on: "fleet-2", cpus: 1, memoryMiB: 256 });
  try {
    const result = await env.exec("sh", ["-ec", probe]);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    optedIn(result.stdout.toString());
    assert.equal((await client.inspect(result.id)).network, "direct");
  } finally {
    await env.stop();
  }
  const isolated = await fleet.run(["run", "--on", "fleet-2", "--no-project", ...size, "sh", "-ec", probe]);
  assert.equal(isolated.stdout.trim(), "lo");
});

test("project exports reach the requested provider and span, then retire", { skip: unixSocketUnavailable || needsFederationBuild }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  await fleet.join("fleet-2");
  const project = join(fleet.directory, "project");
  await mkdir(project);
  await writeFile(join(project, "input"), "hello");
  const status = JSON.parse((await fleet.run(["status", "--json"])).stdout);
  assert.deepEqual(status.machines.map(m => m.name), ["fleet-1", "fleet-2"]);
  assert.ok(status.machines.every(m => m.backends.includes("wasm")));
  assert.ok(status.machines.every(m => m.version === version), "status shows each provider's running version");
  assert.match((await fleet.run(["status"])).stdout, new RegExp(`fleet-2 .* · Fabric ${version.replaceAll(".", "\\.")}`));
  assert.doesNotMatch(JSON.stringify(status), /access|token|invite/);
  const run = (...args) => fleet.run(["run", "--project", project, ...size, ...args]);
  await assert.rejects(run("--on", "fleet-2", "--network", "direct", "touch", "unexpected"), /--allow-guest-network/);
  await assert.rejects(run("--on", "missing", "touch", "unexpected"), /No ready provider named missing/);
  await assert.rejects(readFile(join(project, "unexpected")), { code: "ENOENT" });
  const automatic = () => run("--auto", "sh", "-ec", "echo invocation >> count; FABRIC_SPAN=remote /bin/cat input </dev/null");
  assert.equal((await automatic()).stdout, "hello");
  const [baseline] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(baseline.mode, "local");
  assert.match((await fleet.run(["explain", baseline.id])).stdout, /local baseline/);
  assert.equal((await automatic()).stdout, "hello");
  const [trial] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(trial.mode, "span");
  assert.equal("remoteProcesses" in trial, false);
  assert.equal(trial.resources.length, 2);
  assert.ok(trial.resources.every(host => host.processes >= 1));
  assert.ok(trial.distribution.remoteProcesses > 0);
  const explanation = (await fleet.run(["explain", trial.id])).stdout;
  assert.match(explanation, /local result/);
  assert.match(explanation, /2 of 2 providers.*2 online vCPUs/);
  assert.match(explanation, /1 on origin.*1 remote/);
  assert.match(explanation, /Direct output: 5 bytes/);
  assert.match(explanation, new RegExp(`Local median: ${baseline.finished - baseline.started} ms`));
  assert.equal(trial.distribution.directOutputBytes, Buffer.byteLength("hello"));
  assert.equal(trial.distribution.successfulRemoteProcesses, 1);
  assert.equal(trial.distribution.localMedianMs, baseline.finished - baseline.started);
  assert.equal(await readFile(join(project, "count"), "utf8"), "invocation\ninvocation\n");
  const example = await run("--distributed", "sh", "-ec", "pwd; FABRIC_SPAN=remote /bin/ls -a </dev/null");
  assert.match(example.stdout, /^\/workspace\n/);
  assert.match(example.stdout, /^input$/m);
  const [listing] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.ok(listing.distribution.remoteProcesses > 0);
  const named = await run("--on", "fleet-2", "cat", "input");
  assert.equal(named.stdout, "hello");
  const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(job.receipt.provider.name, "fleet-2");
  const withdrawn = id => assert.rejects(fleet.run(["unshare", "project-" + id]), /No export/);
  await withdrawn(job.id);
  const span = await run("--distributed", "sh", "-ec", "FABRIC_SPAN=remote /bin/cat input </dev/null");
  assert.equal(span.stdout, "hello");
  const [distributed] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(distributed.receipt.members.length, 2);
  assert.ok(distributed.distribution.remoteProcesses > 0);
  assert.equal(distributed.state, "succeeded");
  await withdrawn(distributed.id);
  await assert.rejects(run("--on", "fleet-2", "sh", "-c", "exit 13"), { code: 13 });
  const [failure] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
  assert.equal(failure.state, "failed");
  const detail = (await fleet.run(["explain", failure.id])).stdout;
  assert.match(detail, /Network: isolated \(no outbound connections\)/);
  assert.match(detail, /sh on .*Job exit 13\. Check fabric logs/s);
  await withdrawn(failure.id);
  const running = run("--on", "fleet-2", "sh", "-ec", "echo ready; sleep 90");
  const finished = assert.rejects(running);
  const [output] = await new Promise((resolve, reject) => {
    running.child.stdout.once("data", data => resolve([data]));
    running.then(() => reject(new Error("command ended before cancellation")), reject);
  });
  assert.match(output.toString(), /ready/);
  const [live] = JSON.parse((await fleet.run(["top", "--json"])).stdout);
  assert.equal(live.placement, "fleet-2");
  assert.match((await fleet.run(["explain", live.id])).stdout, /Network: isolated/);
  await fleet.run(["cancel", live.id]);
  await finished;
  assert.equal(JSON.parse((await fleet.run(["inspect", live.id])).stdout).state, "cancelled");
  await withdrawn(live.id);
  assert.equal(await readFile(join(project, "input"), "utf8"), "hello");

  // Abrupt submitter death cannot run normal disposal. Only its own scratch becomes reclaimable.
  const staging = await realpath(join(fleet.home, "staging", "span"));
  const clean = async (...args) => JSON.parse((await fleet.run(["clean", "--json", ...args])).stdout).scratch;
  const pending = run("--distributed", "sh", "-ec", "echo saved > durable; echo scratch > /tmp/session; echo ready; exec sleep 9999");
  const ended = assert.rejects(pending, { signal: "SIGKILL" });
  let path;
  try {
    await new Promise((resolve, reject) => {
      pending.child.stdout.once("data", resolve);
      pending.then(() => reject(new Error("command ended before interruption")), reject);
    });
    const entries = await readdir(staging);
    assert.equal(entries.length, 1);
    path = join(staging, entries[0]);
    assert.deepEqual(await clean(), []);
    assert.deepEqual(await readdir(staging), entries);
  } finally {
    pending.child.kill("SIGKILL");
    await ended;
  }
  assert.deepEqual(await clean("--dry-run"), [{ path, action: "would remove" }]);
  assert.equal((await readdir(staging)).length, 1);
  assert.deepEqual(await clean(), [{ path, action: "removed" }]);
  assert.deepEqual(await readdir(staging), []);
  assert.equal(await readFile(join(project, "durable"), "utf8"), "saved\n");
});

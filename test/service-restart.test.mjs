// Runs the recorded join twice in one FABRIC_HOME. The second start has no invite.
import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { installService, providerArgs, readServiceRecord, serviceLayout } from "../packages/cli/src/service.ts";
import { gpuPeakFile } from "../packages/cli/src/host-pressure.ts";
import { savedState, unreadableSavedState } from "../packages/provider/src/saved-state.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";


const run = promisify(execFile);

function start(args, env) {
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exited = once(child, "close");
  let stopped = false;
  const ready = (async () => {
    const deadline = AbortSignal.timeout(45_000);
    try {
      for (;;) {
        const match = /^Fabric \S+ provider (\S+) (SHA256:[a-f0-9]{64}) at (https:\/\/\S+)/m.exec(stdout);
        if (match?.[1] && match[2] && match[3]) return { name: match[1], id: match[2], url: match[3] };
        if (stdout.includes("Mount grants are issued to ")) return { stdout };
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(50, undefined, { signal: deadline });
      }
    } catch (error) {
      if (deadline.aborted) throw new Error(`provider was not ready\n${stderr}\n${stdout}`, { cause: error });
      throw error;
    }
    throw new Error(`provider exited ${child.exitCode ?? child.signalCode}\n${stderr}\n${stdout}`);
  })();
  return {
    ready,
    async crash() {
      stopped = true;
      child.kill("SIGKILL");
      await exited;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try { await exited; }
      finally { clearTimeout(timer); }
    },
  };
}

test("a restarted join without the invite rejoins the same fabric, and a crashed seed returns on its address", {
  skip: unixSocketUnavailable || needsFederationBuild,
  timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-service-restart-"));
  const running = [];
  t.after(async () => {
    for (const provider of running.reverse()) await provider.stop();
    await rm(root, { recursive: true, force: true });
  });
  const seedHome = join(root, process.platform === "linux" ? "s".repeat(115) : "seed");
  const memberHome = join(root, process.platform === "linux" ? "é".repeat(65) : "member");
  const ignoredHome = join(root, "ignored");
  const seedEnv = { ...process.env, FABRIC_HOME: seedHome };
  const seedArgs = ["up", "--fabric-name", "service", "--name", "seed", "--listen", "127.0.0.1:0", "--no-announce", "--memory-floor-mib", "20480"];
  const seed = start(seedArgs, seedEnv);
  running.push(seed);
  await seed.ready;

  const invite = join(root, "member.invite");
  await run(process.execPath, [bin, "invite", "--out", invite], { env: seedEnv, timeout: 15_000 });
  const paths = serviceLayout({ platform: "linux", homeDirectory: join(root, "user"), uid: 1000 });
  const joinArgs = ["join", "--invite-file", invite, "--name", "member", "--listen", "127.0.0.1:0", "--no-announce", "--max-jobs", "2", "--memory-floor-mib", "20480"];
  await installService(joinArgs, {
    paths,
    fabricHome: memberHome,
    cwd: root,
    run: async (file, args) => ({ code: 0, stdout: args.includes("--property=LoadState")
      ? (existsSync(paths.unitPath) ? "loaded\n" : "not-found\n") : "Linger=yes\n", stderr: "" }),
    missingGroups: async () => [],
  });
  const recorded = await readServiceRecord(paths.recordPath);
  assert.equal(recorded.home, memberHome);
  assert.ok(recorded.args.includes("--invite-file"));
  assert.equal(providerArgs(recorded, true).includes("--invite-file"), false);
  assert.equal(providerArgs(recorded, true).includes(invite), false);

  const serviceArgs = ["service", "run", "--record", paths.recordPath];
  const memberEnv = { ...process.env, FABRIC_HOME: ignoredHome };
  const first = start(serviceArgs, memberEnv);
  running.push(first);
  const joined = await first.ready;
  assert.equal(joined.name, "member");
  assert.notEqual(joined.id, (await seed.ready).id);
  for (const home of [seedHome, memberHome]) {
    const socket = join(home, "control.sock");
    assert.ok((await lstat(socket)).isSocket(), socket);
    t.diagnostic(`control socket (${Buffer.byteLength(socket)} bytes) ${socket}`);
  }
  assert.equal(existsSync(join(memberHome, "membership.json")), true);
  assert.equal(existsSync(join(ignoredHome, "membership.json")), false);
  const listed = await run(process.execPath, [bin, "ls"], { env: seedEnv, encoding: "utf8", timeout: 15_000 });
  assert.match(listed.stdout, /^member {2}ready {2}/m);

  const shared = join(root, "shared");
  await mkdir(shared);
  const share = start(["share", shared, "--as", "control-proof"], { ...memberEnv, FABRIC_HOME: memberHome });
  running.push(share);
  assert.match((await share.ready).stdout, new RegExp(`from ${joined.id}, read-write`));
  await assert.rejects(run(process.execPath, [bin, "unshare", "control-proof"], { env: seedEnv, timeout: 15_000 }), /No export/);
  const unshared = await run(process.execPath, [bin, "unshare", "control-proof"], {
    env: { ...memberEnv, FABRIC_HOME: memberHome }, timeout: 15_000,
  });
  assert.match(unshared.stdout, /Stopped exporting/);
  await share.stop();
  // Install reads the files in `savedState` before it replaces a running service. A JSON file a provider saves and
  // that table does not list would escape that check. The GPU memory peaks, which a GB10 provider keeps, stop no start:
  // a damaged file counts as no history.
  const listedFiles = [...Object.values(savedState).map(entry => entry.file), gpuPeakFile];
  for (const home of [seedEnv.FABRIC_HOME, memberHome]) {
    const unlisted = (await readdir(home)).filter(name => name.endsWith(".json") && !listedFiles.includes(name));
    assert.deepEqual(unlisted, [], `${home} holds a saved file that packages/provider/src/saved-state.ts does not list`);
    assert.equal(await unreadableSavedState(home), undefined);
  }

  await first.stop();
  assert.equal(existsSync(join(memberHome, "control.sock")), false);
  await rm(invite);
  const second = start(serviceArgs, memberEnv);
  running.push(second);
  const rejoined = await second.ready;
  assert.equal(rejoined.id, joined.id);
  assert.equal(rejoined.name, "member");
  const again = await run(process.execPath, [bin, "ls"], { env: seedEnv, encoding: "utf8", timeout: 15_000 });
  assert.match(again.stdout, /^member {2}ready {2}/m);
  assert.match(again.stdout, new RegExp(joined.id));

  // A crashed seed leaves its control socket behind and comes back on the address members pinned.
  const seedAt = (await seed.ready).url;
  await seed.crash();
  assert.equal(existsSync(join(seedHome, "control.sock")), true);
  const restartedSeed = start(seedArgs, seedEnv);
  running.push(restartedSeed);
  assert.equal((await restartedSeed.ready).url, seedAt);
  const afterCrash = await run(process.execPath, [bin, "ls"], { env: seedEnv, encoding: "utf8", timeout: 15_000 });
  assert.match(afterCrash.stdout, /^member {2}ready {2}/m);
  await second.stop();
  await restartedSeed.stop();
  assert.equal(existsSync(join(memberHome, "control.sock")), false);
  assert.equal(existsSync(join(seedHome, "control.sock")), false);
});

test("a provider and a share stop when the script that started them is killed", {
  skip: unixSocketUnavailable || needsFederationBuild,
  timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-parent-"));
  const home = join(root, "home");
  const orphans = [];
  t.after(async () => {
    for (const pid of orphans) try { process.kill(pid, "SIGKILL"); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  // Starts one command from a script of its own. The output ends once the command has exited.
  const from = async (args, ready) => {
    const script = spawn(process.execPath, ["-e", `const child = require("node:child_process").spawn(process.execPath, ${JSON.stringify([bin, ...args])},
      { stdio: ["ignore", "inherit", "inherit"] }); console.log("pid " + child.pid); setInterval(() => {}, 1000);`],
    { env: { ...process.env, FABRIC_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const started = Promise.withResolvers(), ended = Promise.withResolvers();
    for (const stream of [script.stdout, script.stderr]) stream.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      if (ready.test(output)) started.resolve();
    });
    script.once("close", () => { ended.resolve(); started.reject(new Error(output)); });
    await started.promise;
    orphans.push(Number(/^pid (\d+)$/m.exec(output)[1]));
    return { script, kill: async () => { script.kill("SIGKILL"); await ended.promise; return output; } };
  };
  const provider = await from(["up", "--name", "orphan", "--listen", "127.0.0.1:0", "--no-announce"], /^Fabric .* provider orphan /m);
  const shared = join(root, "shared");
  await mkdir(shared);
  const kept = await from(["share", shared, "--as", "kept", "--keep-running"], /^Mount grants are issued/m);
  kept.script.kill("SIGKILL");
  const share = await from(["share", shared, "--as", "orphan"], /^Mount grants are issued/m);
  assert.match(await share.kill(), /process that started this command has ended/);
  const env = { ...process.env, FABRIC_HOME: home };
  await assert.rejects(run(process.execPath, [bin, "unshare", "orphan"], { env, timeout: 15_000 }), /No export/);
  // This one lost its parent before the other did, and still serves.
  await run(process.execPath, [bin, "unshare", "kept"], { env, timeout: 15_000 });
  assert.match(await provider.kill(), /process that started this command has ended/);
  await assert.rejects(run(process.execPath, [bin, "unshare", "orphan"], { env, timeout: 15_000 }), /No running Fabric provider/);
});

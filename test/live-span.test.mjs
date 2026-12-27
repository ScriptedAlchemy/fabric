import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { mainModule } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { readCurrentNativeImage } from "./native-image-check.mjs";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";

const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
const native = kvm ? await checkNative() : undefined;
const skip = unixSocketUnavailable || needsFederationBuild || !native?.available && "needs KVM";

test("fabric run starts a live Span, runs jobs beside each other in it and loses only a lost machine's jobs", { skip }, async t => {
  readCurrentNativeImage(native.imageDir);
  const files = await mkdtemp(join(process.env.FABRIC_HOME, "live-"));
  t.after(() => rm(files, { recursive: true, force: true }));
  const root = join(files, "root.tar"), project = join(files, "project"), input = join(files, "input");
  const busybox = cpioFile(gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  const applets = ["chmod", "cp", "dirname", "head", "mkdir", "mktemp", "mv", "ps", "sed", "setsid",
    "tail", "tar", "test", "tr", "true", "wc"];
  await writeFile(root, busyboxRoot(busybox, [
    ...applets.map(applet => ({ path: `bin/${applet}`, type: "symlink", mode: 0o777, target: "busybox" })),
    { path: "usr/bin/env", type: "symlink", mode: 0o777, target: "/bin/busybox" },
  ]));
  await mkdir(project);
  await writeFile(join(project, "tracked"), "from the project\n");
  await writeFile(input, "from the input\n");

  await using fleet = await startLoopbackFleet(t.signal, ["--memory-floor-mib", "1024"]);
  await fleet.join("fleet-2");
  await fleet.join("fleet-3");
  const environment = join(fleet.home, "environments", "environment-live");
  const live = () => readFile(join(environment, "live.json"), "utf8").then(JSON.parse, () => undefined);
  const until = async (what, check) => {
    for (;;) {
      const found = await check();
      if (found) return found;
      t.signal.throwIfAborted();
      await delay(100, undefined, { signal: t.signal });
    }
  };
  const start = (args, command) => {
    const child = spawn(process.execPath, [mainModule, "run", ...args, "--root", root, "--report-fd", "3", "--", "/bin/sh", "-c", command],
      { env: { ...process.env, FABRIC_HOME: fleet.home }, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    const id = Promise.withResolvers();
    let report = "";
    child.stdio[3].setEncoding("utf8").on("data", chunk => {
      report += chunk;
      const found = /^fabric: job (\S+)/m.exec(report);
      if (found) id.resolve(found[1]);
    });
    const closed = once(child, "close");
    const ended = (async () => {
      const [stdout, stderr, [status]] = await Promise.all([buffer(child.stdout), buffer(child.stderr), closed]);
      id.reject(new Error(report || stderr.toString()));
      const receipt = /^fabric: receipt (.*)$/m.exec(report);
      return { status, stdout: stdout.toString(), stderr: stderr.toString(), report, receipt: receipt && JSON.parse(receipt[1]) };
    })();
    id.promise.catch(() => {});
    return { id: id.promise, ended };
  };
  const run = (args, command) => start(args, command).ended;
  const inspect = async id => JSON.parse((await fleet.run(["inspect", id])).stdout);
  const running = async id => until("a running job", async () => {
    const job = await inspect(id);
    assert.equal(job.finished, undefined, job.problem);
    return job.state === "running" && job;
  });
  const fleetRun = ["--preset", "fleet", "--no-project"];

  await fleet.run(["env", "create", "live", "--jobs", "--root", root, "--span", "--provider", "fleet-1", "--provider", "fleet-2", "--provider", "fleet-3",
    "--cpus", "2", "--memory-mib", "512"]);
  t.after(() => fleet.run(["env", "stop", "live"]).catch(() => {}));

  // Nobody started the Span. The first run boots its own guest and starts it for the next ones.
  const first = await run([...fleetRun, "--memory-mib", "256"], "echo own guest");
  assert.equal(first.status, 0, first.report);
  assert.ok(first.receipt.timings.bootMs > 0);
  const { members } = await until("the live Span", live);
  assert.deepEqual(members.map(({ name }) => name), ["fleet-1", "fleet-2", "fleet-3"]);
  assert.ok(members[0].placement.memoryMiB > members[1].placement.memoryMiB, "the origin has its own size");

  const [copied, pinned] = await Promise.all([
    run(["--preset", "fleet", "--project", project, "--input", `data=${input}`, "--output", "out/deep/result", "--memory-mib", "128"],
      `test "$(id -u)" = 0; cat tracked /fabric/inputs/data; touch /private /tmp/private; test -z "$(ls /fabric-shares 2>/dev/null)"
mkdir -p out/deep; echo made > out/deep/result; if (echo changed > /fabric/inputs/data) 2>/dev/null; then exit 9; fi`),
    run(["--on", "fleet-3", "--no-project"], "test ! -e /private; test $(nproc) = 1; ps | wc -l; echo err >&2; exit 7"),
  ]);
  assert.equal(copied.status, 0, copied.report + copied.stderr);
  assert.equal(copied.stdout, "from the project\nfrom the input\n");
  assert.equal(copied.receipt.timings.bootMs, 0);
  assert.equal(copied.receipt.inputs[0].name, "data");
  assert.equal(await readFile(join(fleet.home, "artifacts", copied.receipt.job, "files/out/deep/result"), "utf8"), "made\n");
  assert.equal(await readFile(input, "utf8"), "from the input\n");
  assert.equal(pinned.status, 7, pinned.report);
  assert.equal(pinned.receipt.provider.name, "fleet-3");
  assert.equal(pinned.stderr, "err\n");
  assert.ok(Number(pinned.stdout) < 10, "a job sees only its own processes");

  const [large, small] = await Promise.all([
    run([...fleetRun, "--memory-mib", "64"], "head -c 200000000 /dev/zero | tail | wc -c"),
    run([...fleetRun, "--memory-mib", "64"], "sleep 1; echo unharmed"),
  ]);
  assert.equal(large.status, 137, large.report);
  assert.equal(small.stdout, "unharmed\n", small.report);

  const cancelled = start([...fleetRun, "--memory-mib", "64"], "setsid sleep 7777 & sleep 7777");
  await running(await cancelled.id);
  await fleet.run(["cancel", await cancelled.id]);
  assert.equal((await cancelled.ended).status, 1);
  assert.equal((await inspect(await cancelled.id)).state, "cancelled");
  for (const name of ["fleet-2", "fleet-3"]) {
    const { stdout } = await fleet.run(["env", "exec", "live", "--", "/bin/sh", "-c",
      `FABRIC_SPAN_TARGET=${name} /bin/sh -c 'ps | grep -c "[s]leep 7777"; true'`]);
    assert.equal(stdout, "0\n", `the cancelled job left nothing on ${name}`);
  }

  // A provider takes its guests with it when it stops, as in a fleet update.
  const lost = start(["--on", "fleet-2", "--no-project"], "sleep 7777");
  const kept = start(["--on", "fleet-3", "--no-project"], "sleep 5; echo finished");
  await Promise.all([running(await lost.id), running(await kept.id)]);
  await fleet.stop("fleet-2");
  const ended = await lost.ended;
  assert.equal(ended.status, 1);
  assert.match(ended.report, /lost · .*fleet-2.*Check for side effects before retrying/);
  assert.equal((await inspect(await lost.id)).state, "lost");
  const finished = await kept.ended;
  assert.equal(finished.status, 0, finished.report);
  assert.equal(finished.stdout, "finished\n");
  // The Span ends after its last job, so the next one can have the machine again.
  await until("retirement", async () => !await live());
  await until("the end", () => stat(join(environment, "session.sock")).then(() => false, () => true));
  assert.deepEqual(await readdir(join(environment, "workspace")), []);
});

import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { probeNativeJob } from "@fabric/guest/native-job";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { optionalJobReceipt } from "./job-receipt.mjs";

const probe = await probeNativeJob();

/** Run the real CLI and return its status with both streams, whatever the status is. */
function fabric(home, ...args) {
  return new Promise(resolve => {
    execFile(process.execPath, [bin, "run", ...args], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024, env: { ...process.env, FABRIC_HOME: home } },
      (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr,
        receipt: optionalJobReceipt(home, stderr) ?? null }));
  });
}

async function inspectJob(home, { stderr }) {
  const id = /^fabric: job ([\w-]+) · guest/m.exec(stderr)?.[1];
  assert.ok(id, stderr);
  const { stdout } = await promisify(execFile)(process.execPath, [bin, "inspect", id, "--json"],
    { env: { ...process.env, FABRIC_HOME: home } });
  return JSON.parse(stdout);
}

test("fabric run --root runs a command in a root built from a tar and caches the image", {
  skip: probe.available ? false : probe.reason, timeout: 300_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "run-root-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home"), archive = join(directory, "root.tar");
  const busybox = cpioFile(gunzipSync(await readFile(join(probe.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  await writeFile(archive, busyboxRoot(busybox));
  const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");

  // The root's /bin/sh rejects `exec --` as dash does, so this fails if the CLI wraps the command in a shell.
  const first = await fabric(home, "--no-project", "--root", archive, "--cpus", "2", "--memory-mib", "512", "--user", "dev", "--cwd", "/work",
    "--env", "GREETING=hello", "--env", "FLAGS=a=b", "--timeout", "2m", "--",
    "sh", "-c", 'echo "$GREETING $FLAGS $(id -u):$(id -g) $PWD $HOME"; nproc; cat /etc/os-release; echo to-stderr >&2; exit 5');
  assert.equal(first.status, 5, first.stderr);
  assert.doesNotMatch(first.stderr, /fabric image build/);
  assert.equal(first.stdout, "hello a=b 1000:1000 /work /home/dev\n2\nID=fabric-test-root\n");
  assert.match(first.stderr, /^to-stderr$/m);
  assert.match(first.stderr, new RegExp(`^fabric: building a root image from ${archive.replaceAll(".", "\\.")}\\. Later runs reuse it\\.$`, "m"));
  assert.match(first.stderr, /^fabric: built the root image in \d+\.\d s\.$/m);
  assert.equal(first.receipt.backend.kind, "native-vm");
  assert.equal(first.receipt.backend.nativeLinuxImage, probe.imageDigest);
  assert.deepEqual(first.receipt.placement.onlineCpus, 2);
  assert.deepEqual(Object.keys(first.receipt.root), ["sha256", "cache", "buildMs"]);
  assert.deepEqual([first.receipt.root.sha256, first.receipt.root.cache], [sha256, "miss"]);
  assert.ok(first.receipt.root.buildMs > 0);
  const { resources: [used] } = await inspectJob(home, first);
  assert.equal(used.backend, "native-vm");
  assert.ok(Number.isFinite(used.cpuMs) && used.cpuMs > 0, JSON.stringify(used));
  assert.ok(Number.isSafeInteger(used.maxRssKiB) && used.maxRssKiB >= 0, JSON.stringify(used));

  const second = await fabric(home, "--no-project", "--root", archive, "--", "tool");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "tool ran\n");
  assert.doesNotMatch(second.stderr, /building|built/);
  assert.deepEqual(second.receipt.root, { sha256, cache: "hit" });
  assert.equal((await readdir(join(home, "roots"))).filter(name => !name.endsWith(".build.lock")).length, 1);

  const missingCommand = await fabric(home, "--no-project", "--root", archive, "--", "pnpm", "-r", "test");
  assert.equal(missingCommand.status, 127);
  assert.match(missingCommand.stderr, /^fabric: pnpm: command not found$/m);
  assert.match(missingCommand.stderr, /Check PATH.*setup\(\).*fabric image build RECIPE.mjs --out ROOT.tar --replace/);
  const intentional = await fabric(home, "--no-project", "--root", archive, "--", "sh", "-c", "exit 127");
  assert.equal(intentional.status, 127);
  assert.doesNotMatch(intentional.stderr, /fabric image build/);
  assert.deepEqual(missingCommand.receipt.root, { sha256, cache: "hit" });
  const { state, exitCode, resources: [unused] } = await inspectJob(home, missingCommand);
  assert.equal(state, "refused");
  assert.equal(exitCode, undefined);
  assert.equal("cpuMs" in unused, false);
  assert.equal("maxRssKiB" in unused, false);

  const slow = await fabric(home, "--no-project", "--root", archive, "--timeout", "1s", "--", "sleep", "30");
  assert.equal(slow.status, 1);
  assert.match(slow.stderr, /^fabric: The command exceeded its 1s timeout\. Pass --timeout to allow longer\.$/m);
  assert.equal(slow.receipt, null);
  const timedOut = await inspectJob(home, slow);
  assert.equal(timedOut.state, "killed");
  assert.equal(timedOut.exitCode, undefined);
  assert.equal(timedOut.problem, "The command exceeded its 1s timeout. Pass --timeout to allow longer.");

  const noUser = await fabric(home, "--no-project", "--root", archive, "--user", "ghost", "--", "true");
  assert.equal(noUser.status, 1);
  const refusal = async (result, problem) => {
    const { id } = await inspectJob(home, result);
    const [job, reported, exit, ...rest] = result.stderr.split("\n");
    assert.equal(job, `fabric: job ${id} · guest · no automatic project mount`);
    assert.equal(reported, problem);
    assert.match(exit, new RegExp(`^fabric: refused · \\S+ · \\d+\\.\\d s · fabric explain ${id.slice(0, 8)}$`));
    assert.deepEqual(rest, [""]);
  };
  await refusal(noUser, 'fabric: user: the root has no user "ghost"; pass a numeric uid');
  const noDirectory = await fabric(home, "--no-project", "--root", archive, "--cwd", "/nowhere", "--", "true");
  await refusal(noDirectory, "fabric: cwd: /nowhere is not a directory in the guest");

  const absent = await fabric(home, "--no-project", "--root", join(directory, "absent.tar"), "--", "true");
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /^fabric: Cannot read the root archive .*absent\.tar: ENOENT$/m);
  await writeFile(join(directory, "root.tar.gz"), gzipSync(await readFile(archive)));
  const zipped = await fabric(home, "--no-project", "--root", join(directory, "root.tar.gz"), "--", "true");
  assert.equal(zipped.status, 2);
  assert.match(zipped.stderr, /root\.tar\.gz is gzip-compressed\. A root archive is an uncompressed tar, so decompress it first\.$/m);
  assert.equal(zipped.stdout, "");

  const withoutRoot = await fabric(home, "--no-project", "--", "sh", "-c", 'echo "$PATH"; ls /init');
  assert.equal(withoutRoot.stdout, "/bin\n/init\n", withoutRoot.stderr);
  assert.equal("root" in withoutRoot.receipt, false);
});

test("a local run that cannot have a work disk fails, and runs in Wasm only when the caller asks for it", {
  skip: needsFederationBuild || (probe.available && process.platform === "linux" ? false : "needs a native VM and /dev/shm"), timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "run-no-disk-"));
  const memory = await mkdtemp("/dev/shm/run-no-disk-");
  t.after(() => Promise.all([directory, memory].map(path => rm(path, { recursive: true, force: true }))));
  const shims = join(directory, "shims");
  await mkdir(shims);
  await writeFile(join(shims, "mkfs.ext4"), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  const cases = [
    { home: memory, env: {}, why: /Native guests keep their files on a local disk\. .*work-disks is on tmpfs\./ },
    { home: join(directory, "home"), env: { PATH: `${shims}:${process.env.PATH}` }, why: /cannot make\. mkfs\.ext4 -V failed: .*Install util-linux and e2fsprogs/ },
  ];
  for (const { home, env, why } of cases) {
    const run = (...args) => new Promise(resolve => {
      execFile(process.execPath, [bin, "run", ...args], { encoding: "utf8", env: { ...process.env, ...env, FABRIC_HOME: home } },
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }));
    });
    const refused = await run("--no-project", "--", "uname", "-s");
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, why);
    assert.match(refused.stderr, /Pass --preset portable to run in the Wasm guest instead/);
    assert.doesNotMatch(refused.stderr, /Falling back to wasm/);
    assert.match(refused.stderr, /\nfabric: refused · \S+ · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);

    const portable = await run("--preset", "portable", "--", "uname", "-s");
    assert.equal(portable.status, 0, portable.stderr);
    assert.equal(portable.stdout, "Linux\n");
    assert.match(portable.stderr, /\nfabric: exit 0 · \S+ wasm · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);
  }
  assert.deepEqual(await readdir(join(memory, "work-disks")).catch(() => []), []);
});

test("--cwd, --env, --user and --timeout reach a wasm guest", {
  skip: needsFederationBuild, timeout: 120_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "run-portable-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ran = await fabric(home, "--preset", "portable", "--cwd", "/tmp", "--env", "GREETING=hello", "--env", "FLAGS=a=b", "--user", "0",
    "--timeout", "1m", "--", "sh", "-c", 'echo "$GREETING $FLAGS $PWD $(id -u)"');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, "hello a=b /tmp 0\n");
  assert.equal(ran.receipt.backend.kind, "wasm");
  const slow = await fabric(home, "--no-project", "--preset", "portable", "--timeout", "1s", "--", "sleep", "30");
  assert.equal(slow.status, 1);
  assert.match(slow.stderr, /^fabric: The command exceeded its 1s timeout\. Pass --timeout to allow longer\.$/m);
  const timedOut = await inspectJob(home, slow);
  assert.equal(timedOut.state, "killed");
  assert.equal(timedOut.exitCode, undefined);
  assert.equal(timedOut.problem, "The command exceeded its 1s timeout. Pass --timeout to allow longer.");
});

test("a portable run with a leading separator records a confirmed guest exit 1", {
  skip: needsFederationBuild, timeout: 120_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "run-portable-exit-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await fabric(home, "--preset", "portable", "--cpus", "1", "--memory-mib", "256", "--", "sh", "-c", "exit 1");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.receipt.backend.kind, "wasm");
  const job = await inspectJob(home, result);
  assert.equal(job.state, "failed");
  assert.equal(job.exitCode, 1);
});

test("a portable guest's confirmed launch refusal has no guest exit code", {
  skip: needsFederationBuild, timeout: 120_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "run-portable-refusal-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await fabric(home, "--no-project", "--preset", "portable", "--cpus", "1", "--memory-mib", "256",
    "--user", "fabric-test-missing-user", "--", "true");
  assert.equal(result.status, 1, result.stderr);
  const job = await inspectJob(home, result);
  assert.equal(job.state, "refused");
  assert.equal(job.exitCode, undefined);
  assert.match(job.problem, /no user fabric-test-missing-user/);
});

test("a portable run sends stdin EOF and prints output beyond the capture limit without --stdin", {
  skip: needsFederationBuild, timeout: 120_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "run-portable-output-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const script = "if read unexpected; then exit 3; fi; echo eof; head -c 1200000 /dev/zero | tr '\\0' x; echo; echo last";
  const ran = await fabric(home, "--preset", "portable", "--cpus", "1", "--memory-mib", "256", "--", "sh", "-c", script);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.length, "eof\n".length + 1_200_000 + "\nlast\n".length);
  assert.ok(ran.stdout.startsWith("eof\n"));
  assert.ok(ran.stdout.endsWith("x\nlast\n"));
  assert.equal(ran.receipt.backend.kind, "wasm");
});

test("the portable CLI reports a timeout that expires during Wasm boot", {
  skip: needsFederationBuild,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "run-portable-boot-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const preload = join(home, "deadline.mjs");
  await writeFile(preload, `
    import { registerHooks } from "node:module";
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = ms => ms === 123_000 ? deadline.signal : timeout(ms);
    globalThis.expireGuestBoot = () => deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
    const remote = "export const loadNodeRemote = async () => ({ async boot() { globalThis.expireGuestBoot(); throw new Error('aborted'); } });";
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "@fabric/client/node") {
          return { url: "data:text/javascript," + encodeURIComponent(remote), shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
  `);
  await assert.rejects(promisify(execFile)(process.execPath,
    ["--import", preload, bin, "run", "--preset", "portable", "--timeout", "123s", "--", "true"],
    { env: { ...process.env, FABRIC_HOME: home } }), {
    code: 1,
    stdout: "",
    stderr: /^fabric: job [a-f0-9-]+ · guest · no automatic project mount\nfabric: The command exceeded its 123s timeout\. Pass --timeout to allow longer\.\nfabric: killed · \S+ · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/,
  });
});

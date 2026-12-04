// The one way to run a measurement on a local two-member guest: one guest over
// two endpoints on this machine (unix transport), the second a child process
// running the same script. A harness calls withPair() and gets the guest, a
// shell, CPU masks and measure(); it never boots, spawns or cleans up itself.
//
// measure() is the only timed step, and it refuses work it cannot check: the
// command must print the sha256 of what it produced, and every phase that
// names the same `work` must print the same digest. A phase that lost jobs
// therefore fails instead of looking fast. report() carries the kernel image's
// hash and boot arguments, so a result always says what it ran on.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";

const log = message => process.stderr.write(`${message}\n`);
// The pager's unit on macOS and on the 64 KiB-page Sparks: sixteen 4 KiB guest pages.
export const unitBytes = 65536;

async function machineFor(entry, name) {
  const federation = createInstance({ name, plugins: [nodeRemotes()], remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
  return federation.loadRemote("unkernel_remote/machine");
}

/**
 * A measured phase counts only if its command proved what it produced: its
 * last line is a sha256, equal to every earlier phase of the same work.
 */
export function checkWork(digests, name, work, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`${name}: a measured command must end by printing the sha256 of its output (use: ... | sha256sum | cut -d" " -f1), got "${digest}"`);
  if (digests.has(work) && digests.get(work) !== digest) throw new Error(`${name}: output differs from an earlier phase of the same work "${work}"`);
  digests.set(work, digest);
}

/** The hex CPU mask of CPUs first..first+count-1, for any number of CPUs. */
export const cpuMask = (first, count) => (((1n << BigInt(count)) - 1n) << BigInt(first)).toString(16);

/**
 * Boot the pair and run body({ vm, sh, measure, report, cpus, perMember, masks }).
 * `self` is the calling script's import.meta.url. Returns what body returns.
 * KERNEL_ARGS adds kernel arguments; PLACEMENT picks the policy (default "numa");
 * CPUS_PER_MEMBER sets the size (default 8); GUEST_JIT=0 turns the JIT off.
 */
export async function withPair({ self, kernelPath, manifest = "dist/node/mf-manifest.json", memoryMiB = 1536 }, body) {
  const leaf = process.env.FABRIC_PAIR_LEAF && JSON.parse(process.env.FABRIC_PAIR_LEAF);
  const policy = { placement: process.env.PLACEMENT ?? "numa" };
  if (leaf) {
    const machine = await machineFor(leaf.entry, "pair_leaf");
    await machine.join({ kernel: new Uint8Array(await readFile(leaf.kernel)),
      fabric: { transport: { kind: "unix", directory: leaf.directory }, maxMemoryMiB: leaf.memoryMiB, policy, log } });
    process.exit(0);
  }
  if (!kernelPath) throw new TypeError("withPair needs a kernel image path");
  const entry = URL.canParse(manifest) ? manifest : pathToFileURL(resolve(manifest)).href;
  const kernel = new Uint8Array(await readFile(kernelPath));
  const perMember = Number(process.env.CPUS_PER_MEMBER ?? 8), cpus = 2 * perMember;
  const kernelArgs = (process.env.KERNEL_ARGS ?? "").split(" ").filter(Boolean);
  const work = await mkdtemp(join(tmpdir(), "uk-pair-"));
  const directory = join(work, "leaf");
  await mkdir(directory, { mode: 0o700 });
  const child = spawn(process.execPath, [fileURLToPath(self)], { stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, FABRIC_PAIR_LEAF: JSON.stringify({ entry, kernel: resolve(kernelPath), directory, memoryMiB }) } });
  try {
    const machine = await machineFor(entry, "pair_primary");
    const vm = await machine.boot({ kernel, cpus, memoryMiB, fabric: { transport: { kind: "unix", directory }, primaryCpus: perMember,
      policy, bootArgs: kernelArgs, jit: process.env.GUEST_JIT !== "0", bootTimeoutMs: 600_000, log } });
    try {
      const sh = async (command, input) => {
        const result = await vm.exec("sh", ["-ec", command], { timeout: 600_000, input });
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      };
      assert.equal(await sh("cat /sys/devices/system/node/node0/cpulist /sys/devices/system/node/node1/cpulist"), `0-${perMember - 1}\n${perMember}-${cpus - 1}`);
      const nodeDistance = await sh("cat /sys/devices/system/node/node0/distance");
      // user + nice + system jiffies per member, from the per-CPU lines of /proc/stat.
      const busy = async () => (await sh("grep '^cpu[0-9]' /proc/stat")).split("\n").reduce((sum, line) => {
        const [name, user, nice, system] = line.split(/\s+/);
        sum[Number(name.slice(3)) < perMember ? 0 : 1] += Number(user) + Number(nice) + Number(system);
        return sum;
      }, [0, 0]);
      const digests = new Map();
      /**
       * Time `command` and count the pages both pagers fetched for it. Its
       * last output line must be the sha256 of its work; phases sharing
       * `work` must agree on it. `hottest` also returns that many hot pages.
       */
      async function measure(name, command, { work = name, hottest } = {}) {
        const [before, busyBefore, started] = [await vm.fabric.stats({ hottest }), await busy(), performance.now()];
        const digest = (await sh(command)).split("\n").at(-1);
        const seconds = Math.round((performance.now() - started) / 10) / 100;
        const [after, busyAfter] = [await vm.fabric.stats({ hottest }), await busy()];
        checkWork(digests, name, work, digest);
        const sides = [after.primary, after.secondary], both = key => sides.reduce((n, side) => n + Number(side?.[key] ?? 0), 0);
        const delta = key => both(key) - [before.primary, before.secondary].reduce((n, side) => n + Number(side?.[key] ?? 0), 0);
        return { phase: name, work, digest, seconds, waits: delta("waited"), waitSeconds: Math.round(delta("waitNs") / 1e7) / 100,
          sentMiB: Math.round(delta("wireBytesSent") / 1048576), readFaults: both("readFaults"), writeFaults: both("writeFaults"),
          busyJiffies: busyAfter.map((n, i) => n - busyBefore[i]),
          ...(hottest && { hottest: sides.flatMap(side => side.hottest ?? []) }) };
      }
      const report = () => ({ kernel: { path: kernelPath, sha256: createHash("sha256").update(kernel).digest("hex") }, kernelArgs: kernelArgs.join(" "),
        policy, guest: { cpus, perMember, memoryMiB, transport: "unix", jit: process.env.GUEST_JIT !== "0", nodeDistance } });
      return await body({ vm, sh, measure, report, cpus, perMember, log,
        masks: { primary: cpuMask(0, perMember), secondary: cpuMask(perMember, perMember) } });
    } finally { await vm.stop(); }
  } finally {
    // A child ended by a signal has a signalCode and no exitCode.
    await new Promise(done => child.exitCode !== null || child.signalCode !== null ? done() : (child.once("exit", done), setTimeout(() => child.kill("SIGKILL"), 5000)));
    await rm(work, { recursive: true, force: true });
  }
}

// Pause a running guest partway through a digest workload and restore it in
// another process. By default both processes run on this host.
// MOTION_MOVER names an executable called with SNAPSHOT_PATH KERNEL_PATH.
// It copies the snapshot, runs --restore SNAPSHOT_PATH KERNEL_PATH --report-host
// at the destination, and prints the resulting JSON with a numeric copyMs.
// The shipped checkpoint-motion-ssh.sh reads MOTION_SSH_HOST, MOTION_SSH_NODE,
// and MOTION_SSH_CHECKOUT. Install identical kernel builds on both hosts.
// MOTION_SMOKE=1 runs one 256 MiB trial and prints the result to stdout.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createKernel, decodeSnapshot, encodeSnapshot } from "../../third_party/unkernel/js/node.ts";
import { armOrder, isCount, kernelsFor, networkFor, phaseDigest, summarize } from "../../packages/bench/src/derive.ts";
import { readLocalMachineIdentity } from "../../packages/bench/src/machine-identity.ts";
import { isProvider, validateRecord, writeRecord } from "../../packages/bench/src/record.ts";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const blocks = 24;
const pauseAfter = 12;

// Fixed before the runs. No retained Fabric preset moves a running guest.
// Checkpoint encode/restore is the motion measured here, not live page trading.
const features = [
  {
    name: "local",
    where: ["design/DESIGN.md (preset table)", "packages/guest/src/run.ts"],
    movesRunningGuest: false,
    note: "The job starts and ends on this machine.",
  },
  {
    name: "fleet",
    where: ["design/DESIGN.md (preset table, amendment 6)", "packages/client/src/batch.ts"],
    movesRunningGuest: false,
    note: "A whole job is placed on one provider. A lost connection is not replayed, so a running guest is not moved.",
  },
  {
    name: "workspace",
    where: ["design/DESIGN.md (preset table)", "packages/provider/src/workspace-provider.ts"],
    movesRunningGuest: false,
    note: "A native process runs on the provider that owns the worktree.",
  },
  {
    name: "portable",
    where: ["design/DESIGN.md (preset table)", "packages/guest/src/web.ts"],
    movesRunningGuest: false,
    note: "Wasm runs on this machine or in this browser tab.",
  },
  {
    name: "checkpoint resume",
    where: [
      "packages/guest/src/index.ts",
      "packages/guest/src/saved-machine.ts",
      "third_party/unkernel/js/core/snapshot.ts",
      "demos/fabric/restore-cpu-online.mjs",
    ],
    movesRunningGuest: false,
    note: "The guest is parked, the snapshot is copied, and another host restores it. That is the motion this script measures.",
  },
  {
    name: "lab shared guest",
    where: ["the quarantined machine module"],
    movesRunningGuest: false,
    note: "A shared guest was divided across hosts at boot. It did not pause a guest that was already running and resume it on another machine.",
  },
  {
    name: "region lending",
    where: ["the quarantined memory module"],
    movesRunningGuest: false,
    note: "The lab memory module moves a quiesced region between owners. It does not move a running guest.",
  },
  {
    name: "ownership model",
    where: ["packages/guest/src/ownership-model.ts"],
    movesRunningGuest: false,
    note: "The model records observations. It does not place or move a guest.",
  },
];

const workload = `i=0
: > /tmp/acc
while [ "$i" -lt ${pauseAfter} ]; do
  printf 'fabric-checkpoint-motion %s\\n' "$i" | sha256sum >> /tmp/acc
  printf '%s\\n' "$i" > /tmp/progress
  i=$((i + 1))
done
printf '%s\\n' ready > /tmp/progress
while [ ! -f /tmp/go ]; do
  sleep 0.05
done
while [ "$i" -lt ${blocks} ]; do
  printf 'fabric-checkpoint-motion %s\\n' "$i" | sha256sum >> /tmp/acc
  printf '%s\\n' "$i" > /tmp/progress
  i=$((i + 1))
done
sha256sum /tmp/acc > /tmp/digest
printf '%s\\n' done > /tmp/progress
`;

const arms = [
  { name: "256MiB", memoryMiB: 256, kernel: join(root, "build/unkernel.wasm"), backend: "wasm" },
  { name: "2048MiB", memoryMiB: 2048, kernel: join(root, "build/unkernel.wasm"), backend: "wasm" },
  {
    name: "8192MiB",
    memoryMiB: 8192,
    kernel: join(root, "build/unkernel-memory64.wasm"),
    backend: "wasm-memory64",
  },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function guest(vm, command, signal, input) {
  const result = await vm.exec("sh", ["-ec", command], {
    user: "root",
    timeout: 180_000,
    signal,
    ...(input !== undefined ? { input } : {}),
  });
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || `guest exit ${result.exitCode}`);
  return result.stdout;
}

async function boot(arm, restore, signal) {
  const started = performance.now();
  const vm = await createKernel({
    worker: true,
    kernel: arm.kernel,
    cpus: 1,
    log: () => {},
    signal,
    ...(restore ? { restore } : { memoryMiB: arm.memoryMiB }),
  });
  await guest(vm, "echo up", signal);
  return { vm, bootMs: performance.now() - started };
}

async function release(vm) {
  if (!vm) return;
  await vm.stop().catch(() => {});
}

async function install(vm, signal) {
  await guest(vm, "cat >/tmp/work.sh && chmod +x /tmp/work.sh", signal, workload);
  const pid = (await guest(vm, "sh /tmp/work.sh </dev/null >/dev/null 2>&1 & echo $!", signal)).trim();
  if (!/^\d+$/.test(pid)) throw new Error(`workload did not start: ${pid}`);
  return pid;
}

async function waitReady(vm, signal) {
  const deadline = performance.now() + 180_000;
  let last = "";
  while (performance.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    last = (await guest(vm, "cat /tmp/progress 2>/dev/null || echo missing", signal)).trim();
    if (last === "ready") return;
    if (last === "done") throw new Error("workload finished before the checkpoint");
    await delay(100);
  }
  throw new Error(`timed out waiting to pause, last progress ${last || "missing"}`);
}

async function readDigest(vm, signal) {
  const deadline = performance.now() + 180_000;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const out = (await guest(vm, "if [ -f /tmp/digest ]; then awk 'NR==1 { print $1 }' /tmp/digest; else echo wait; fi", signal)).trim();
    if (/^[a-f0-9]{64}$/.test(out)) return out;
    await delay(100);
  }
  throw new Error("timed out waiting for the digest");
}

async function memTotalKiB(vm, signal) {
  return Number((await guest(vm, "awk '/MemTotal/ { print $2 }' /proc/meminfo", signal)).trim());
}

async function uninterrupted(arm, signal) {
  const wallStart = performance.now();
  const { vm, bootMs } = await boot(arm, undefined, signal);
  try {
    await install(vm, signal);
    await waitReady(vm, signal);
    const memory = await memTotalKiB(vm, signal);
    await guest(vm, "test ! -f /tmp/go && : >/tmp/go", signal);
    const digest = await readDigest(vm, signal);
    return {
      kind: "uninterrupted",
      arm: arm.name,
      memoryMiB: arm.memoryMiB,
      memTotalKiB: memory,
      memory64: vm.memory64 === true,
      bootMs,
      totalMs: performance.now() - wallStart,
      digest,
    };
  } finally {
    await release(vm);
  }
}

async function pauseAndMove(arm, signal, mover) {
  const wallStart = performance.now();
  const { vm, bootMs } = await boot(arm, undefined, signal);
  const directory = await mkdtemp(join(tmpdir(), "fabric-motion-"));
  const snapPath = join(directory, "guest.snap");
  try {
    const guestPid = await install(vm, signal);
    await waitReady(vm, signal);
    const memory = await memTotalKiB(vm, signal);
    await guest(vm, "test ! -f /tmp/go && test ! -f /tmp/digest && test \"$(cat /tmp/progress)\" = ready", signal);
    const pauseStart = performance.now();
    let pauseMs = 0;
    let encodeMs = 0;
    let encoded;
    await vm.snapshot({
      dropCaches: false,
      commit: (snapshot) => {
        pauseMs = performance.now() - pauseStart;
        const encodeStart = performance.now();
        encoded = encodeSnapshot(snapshot);
        encodeMs = performance.now() - encodeStart;
      },
    });
    if (!encoded) throw new Error("snapshot commit did not encode");
    await release(vm);
    const writeStart = performance.now();
    await writeFile(snapPath, encoded);
    const writeMs = performance.now() - writeStart;
    const snapshotBytes = encoded.byteLength;
    encoded = undefined;
    const restored = await restoreInChild(snapPath, arm.kernel, mover, signal);
    if (mover && (!restored ||
      ![restored.copyMs, restored.readMs, restored.restoreMs, restored.finishMs].every((ms) => Number.isFinite(ms) && ms >= 0) ||
      !isCount(restored.memTotalKiB))) {
      throw new Error("checkpoint mover returned invalid restore timing or memory");
    }
    const totalMs = performance.now() - pauseStart;
    return {
      kind: "checkpoint",
      arm: arm.name,
      memoryMiB: arm.memoryMiB,
      memTotalKiB: memory,
      guestPid: Number(guestPid),
      progressAtPause: "ready",
      blocksDone: pauseAfter,
      blocks: blocks,
      pauseMs,
      encodeMs,
      snapshotBytes,
      writeMs,
      readMs: restored.readMs,
      transferMs: writeMs + restored.readMs + (mover ? restored.copyMs : 0),
      ...(mover && {
        copyMs: restored.copyMs,
        destination: restored.host,
        destinationKernelSha256: restored.kernelSha256,
      }),
      restoreMs: restored.restoreMs,
      finishMs: restored.finishMs,
      totalMs,
      bootMs,
      wallMs: performance.now() - wallStart,
      digest: restored.digest,
      restoredMemTotalKiB: restored.memTotalKiB,
    };
  } finally {
    await release(vm);
    await rm(directory, { recursive: true, force: true });
  }
}

function restoreInChild(snapPath, kernelPath, mover, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(mover || process.execPath, mover ? [snapPath, kernelPath] : [scriptPath, "--restore", snapPath, kernelPath], {
      stdio: ["ignore", "pipe", "inherit"],
      ...(mover && { signal }),
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", reject);
    child.on("close", (code, killedBy) => {
      if (code !== 0) {
        reject(new Error(`restore process exited ${code ?? killedBy}${out ? `: ${out}` : ""}`));
        return;
      }
      try { resolve(JSON.parse(out)); }
      catch (error) { reject(new Error(`restore process returned ${out || error.message}`)); }
    });
  });
}

async function restoreMain(snapPath, kernelPath, reportHost) {
  const host = reportHost ? {
    identity: await readLocalMachineIdentity(),
    load: await hostLoad(),
  } : undefined;
  const readStart = performance.now();
  const bytes = await readFile(snapPath);
  const readMs = performance.now() - readStart;
  const signal = AbortSignal.timeout(600_000);
  const restoreStart = performance.now();
  const kernel = reportHost ? await readFile(kernelPath) : kernelPath;
  const vm = await createKernel({
    worker: true,
    kernel,
    cpus: 1,
    log: () => {},
    signal,
    restore: decodeSnapshot(bytes),
  });
  try {
    await guest(vm, "echo up", signal);
    const restoreMs = performance.now() - restoreStart;
    const finishStart = performance.now();
    await guest(vm, "test ! -f /tmp/go && : >/tmp/go", signal);
    const digest = await readDigest(vm, signal);
    const memory = await memTotalKiB(vm, signal);
    process.stdout.write(JSON.stringify({
      readMs,
      restoreMs,
      finishMs: performance.now() - finishStart,
      digest,
      memTotalKiB: memory,
      ...(host && { host, kernelSha256: fileSha256(kernel) }),
    }));
  } finally {
    await release(vm);
  }
}

async function hostLoad() {
  const [one, five, fifteen] = loadavg();
  const loadAverage = [one, five, fifteen];
  const sample = await execute("ps", ["-A", "-o", "pid=", "-o", "pcpu=", "-o", "comm="], {
    timeout: 1000,
    env: { ...process.env, LC_ALL: "C" },
  }).catch(() => undefined);
  if (!sample) return { loadAverage };
  const busiest = sample.stdout.split("\n").flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(row);
    const command = match?.[3] && basename(match[3].trim());
    const cpu = Number(match?.[2]);
    if (!command || command === "ps" || Number(match?.[1]) === process.pid || !(cpu > 0)) return [];
    return [{ command, cpu }];
  }).sort((a, b) => b.cpu - a.cpu).slice(0, 5).map((entry) => entry.command);
  return { loadAverage, ...(busiest.length ? { busiest } : {}) };
}

function fileSha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function passedRun(round, arm, motion, imageSha256, provider) {
  const job = {
    provider,
    backend: arm.backend,
    ms: motion.wallMs,
    bootMs: motion.bootMs,
    execMs: motion.wallMs - motion.bootMs,
    sha256: motion.digest,
    receipt: { backend: arm.backend, imageSha256, exitCode: 0 },
  };
  return {
    round,
    arm: arm.name,
    status: "passed",
    phases: [{ work: "checkpoint-motion", ms: motion.wallMs, jobs: [job], sha256: phaseDigest([job]) }],
    motion,
  };
}

async function measureMain() {
  const smoke = process.env.MOTION_SMOKE === "1";
  const mover = process.env.MOTION_MOVER;
  const rounds = smoke ? 1 : 5;
  const selected = smoke ? arms.filter((arm) => arm.memoryMiB === 256) : arms;
  const names = selected.map((arm) => arm.name);
  const startedAt = new Date().toISOString();
  const signal = AbortSignal.timeout(smoke ? 600_000 : 3_600_000);
  const [identity, load] = await Promise.all([readLocalMachineIdentity(), hostLoad()]);
  const backends = [...new Set(selected.map((arm) => arm.backend))];
  const imageSha256 = new Map();
  for (const arm of selected) {
    if (!imageSha256.has(arm.kernel)) imageSha256.set(arm.kernel, fileSha256(await readFile(arm.kernel)));
  }
  const reference = [];
  for (const arm of selected) {
    console.error(`uninterrupted ${arm.name}`);
    const result = await uninterrupted(arm, signal);
    console.error(`uninterrupted ${arm.name} ${result.digest} ${result.totalMs.toFixed(0)}ms`);
    reference.push(result);
  }
  const expected = reference[0].digest;
  for (const result of reference) {
    if (result.digest !== expected) {
      throw new Error(`${result.arm} uninterrupted digest ${result.digest} differs from ${expected}`);
    }
  }
  const runs = [];
  let destination;
  for (let round = 1; round <= rounds; round++) {
    for (const name of armOrder(names, round)) {
      const arm = selected.find((item) => item.name === name);
      console.error(`round ${round} ${arm.name}`);
      const { destination: host, destinationKernelSha256, ...motion } = await pauseAndMove(arm, signal, mover);
      if (motion.digest !== expected) {
        throw new Error(`round ${round} ${arm.name} digest ${motion.digest} differs from uninterrupted ${expected}`);
      }
      if (mover) {
        if (destinationKernelSha256 !== imageSha256.get(arm.kernel)) {
          throw new Error(`round ${round} ${arm.name} destination kernel differs from the source image`);
        }
        const provider = { name: "destination", identity: host?.identity, load: host?.load, backends };
        if (!isProvider(provider)) throw new Error("checkpoint mover returned an invalid destination host");
        if (destination && destination.identity.id !== provider.identity.id) {
          throw new Error("checkpoint destination changed during the measurement");
        }
        destination ??= provider;
      }
      console.error(`round ${round} ${arm.name} pause ${motion.pauseMs.toFixed(0)}ms snapshot ${motion.snapshotBytes} transfer ${motion.transferMs.toFixed(0)}ms restore ${motion.restoreMs.toFixed(0)}ms total ${motion.totalMs.toFixed(0)}ms`);
      runs.push(passedRun(round, arm, motion, imageSha256.get(arm.kernel), destination?.name ?? "local"));
    }
  }
  if (smoke && !mover) {
    process.stdout.write(JSON.stringify({ reference, runs }, null, 2) + "\n");
    return;
  }
  const source = { name: destination ? "source" : "local", identity, backends, load };
  const providers = destination ? [source, destination] : [source];
  const record = {
    schema: 2,
    mode: destination ? "checkpoint-motion" : "local",
    startedAt,
    scope: "Checkpoint motion of a running one-vCPU Wasm guest between two Node processes on this Mac. Local processes, not hardware. The guest hashes 24 blocks, is snapshotted while it waits after block 12, and a second process restores that snapshot and finishes. 8192 MiB uses the memory64 kernel (one 64-bit Wasm memory). 256 MiB and 2048 MiB use the same 32-bit kernel.",
    method: [
      "No retained Fabric feature moves a running guest between machines. The lab shared guest is divided at boot and was not measured, because turning it into pause/move/resume would be new work.",
      "Each memory size first runs the guest script to completion without a snapshot. Every later run must print that same sha256.",
      "A run boots one vCPU, starts the script, waits until /tmp/progress is ready and /tmp/go is absent, then snapshot({ commit, dropCaches: false }). Commit parks the guest. encodeSnapshot runs inside that commit. The encoded bytes are written to a temporary file. A second Node process reads the file, decodeSnapshot, and createKernel({ restore }). It creates /tmp/go and waits for /tmp/digest.",
      "Arm order alternates 256MiB, 2048MiB, and 8192MiB across five rounds.",
      "phase.ms is the wall time from the boot call through the restored digest. bootMs ends at the first guest command. motion.totalMs starts at the snapshot call and ends when the second process has the digest. motion.pauseMs ends when commit receives the snapshot. motion.transferMs is the file write plus the second process's read. motion.restoreMs ends at the first command after restore.",
      `guest script:\n${workload}`,
    ],
    doesNotShow: [
      "Motion between two machines, or any network transfer. Both processes are on this Mac.",
      "The cost of a densely dirtied guest. encodeSnapshot stores only non-zero 64 KiB chunks.",
      "A multi-bank guest. 8192 MiB is one memory64. It is not the banked layout used above 16 GiB.",
      "Live page trading. The lab pair cannot pause a running guest and resume it elsewhere without new work.",
      "Application, compiler, or multi-vCPU behavior. The workload is twenty-four busybox sha256 invocations.",
    ],
    network: networkFor(providers, destination ? "none" : "local-socket"),
    providers,
    rounds,
    arms: names,
    features,
    reference,
    runs,
  };
  if (destination) {
    const placement = record.network === "hardware" ? "between two hosts with distinct machine identities" : "between two processes on one host";
    const images = selected.map((arm) => `${arm.name} (${arm.backend})`).join(", ");
    record.scope = `Checkpoint motion of a running one-vCPU Wasm guest ${placement}, using ${images}. The guest hashes 24 blocks, pauses after block 12, and resumes from a copy of the encoded snapshot.`;
    record.method = [
      "Run the 24-block digest workload uninterrupted on the source for each memory size. Compare every restored digest with the uninterrupted reference.",
      "Boot one vCPU on the source, wait for the workload to reach block 12, and park the guest with snapshot({ commit, dropCaches: false }). Encode the snapshot inside commit and write it to a temporary file.",
      "Invoke the configured mover with the snapshot and kernel paths. The mover copies the snapshot and runs --restore at the destination. The destination reads and decodes the snapshot, restores the guest, creates /tmp/go, and returns its digest, kernel SHA-256, machine identity and load. Verify the kernel SHA-256 against the source image and require the same destination identity for every trial.",
      `Rotate the arm order (${names.join(", ")}) across ${rounds} ${rounds === 1 ? "round" : "rounds"}.`,
      "motion.transferMs adds the source file write, the mover's copy time, and the destination file read. For the SSH mover, copyMs measures the full scp command including connection setup.",
      "motion.pauseMs ends when commit receives the snapshot. motion.restoreMs runs from the destination kernel load through the first command after restore. motion.totalMs runs from snapshot invocation until the mover returns. phase.ms also includes the source guest startup and the wait to reach the checkpoint.",
      `guest script:\n${workload}`,
    ];
    record.doesNotShow = [
      "The cost of a densely dirtied guest. encodeSnapshot stores only non-zero 64 KiB chunks.",
      "The multi-bank memory64 layout used by guests above 16 GiB.",
      "Application, compiler, or multi-vCPU behavior. The workload is twenty-four BusyBox SHA-256 invocations.",
      "Live page trading.",
      "Link performance beyond the snapshot copies in this run.",
    ];
  }
  record.kernels = kernelsFor(runs);
  record.summary = summarize(names, runs);
  if (smoke) {
    const problems = validateRecord(record);
    if (problems.length) throw new Error(problems.join("\n"));
    process.stdout.write(JSON.stringify(record, null, 2) + "\n");
    return;
  }
  const path = await writeRecord(record, join(root, "demos/cluster/results"));
  console.error(path);
}

if (process.argv[2] === "--restore") {
  await restoreMain(process.argv[3], process.argv[4], process.argv[5] === "--report-host");
} else {
  await measureMain();
}

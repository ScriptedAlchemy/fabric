import { createHash } from "node:crypto";
import { availableParallelism, hostname } from "node:os";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { bundledKernelUrl, Kernel } from "unkernel/node";
import { bundledBoot, createKernelOn, loadKernelModule, moduleIsMemory64 } from "#unkernel-core";
import { nodePlatform } from "#unkernel-platform";
import { ConsoleRing, ConsoleRingReader } from "../third_party/unkernel/js/core/console-ring.ts";

const platform = nodePlatform(bundledKernelUrl);
const now = () => performance.timeOrigin + performance.now();
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function session({ control, paging }, signal) {
  // libuv must never read frames belonging to the native pager.
  paging.pause();
  paging._handle?.readStop();
  const fd = paging._handle?.fd;
  if (!Number.isInteger(fd) || fd < 0) throw new Error("Expected a connected paging socket");
  control.setNoDelay();
  const lines = createInterface({ input: control, crlfDelay: Infinity, signal });
  const messages = lines[Symbol.asyncIterator]();
  return {
    fd,
    send(message) { control.write(JSON.stringify(message) + "\n"); },
    async receive() {
      const { done, value } = await messages.next();
      if (done) throw new Error("Cluster CPU control channel closed");
      return JSON.parse(value);
    },
    close() { lines.close(); control.end(); },
  };
}

// Wasm wait queues belong to one V8 process. Linux records the interrupt in
// coherent RAM before notifying and rechecks the word after a wake.
function relayWakeups(memory, wordSlots, irqWord0) {
  const words = new Int32Array(memory.buffer);
  const addresses = irqWord0 ? [irqWord0] : [];
  const timer = setInterval(() => {
    for (const slot of wordSlots) {
      const address = Atomics.load(words, slot / 4) >>> 0;
      if (address) {
        addresses.push(address);
        wordSlots.delete(slot);
      }
    }
    for (const address of addresses) Atomics.notify(words, address / 4);
  }, 2);
  timer.unref();
  return () => clearInterval(timer);
}

function checkShape(cpus, primaryCpus, memoryMiB) {
  if (!Number.isSafeInteger(cpus) || !Number.isSafeInteger(primaryCpus) ||
      primaryCpus < 1 || primaryCpus >= cpus) throw new RangeError("Both hosts need at least one vCPU");
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64) throw new RangeError("Expected at least 64 MiB of guest RAM");
}

function expect(message, type) {
  if (message.type !== type) throw new Error(message.error ?? `Expected cluster message ${type}`);
}

function startWorker(source, init, onMessage, onError) {
  const worker = new Worker(source, { eval: true, name: `unkernel-cpu-${init.cpu}` });
  let stopping = false;
  worker.on("message", onMessage);
  worker.on("error", e => { if (!stopping) onError(e); });
  worker.on("exit", code => {
    if (!stopping) onError(new Error(`CPU ${init.cpu} worker exited with code ${code}`));
  });
  worker.postMessage(init);
  return () => { stopping = true; return worker.terminate(); };
}

export async function bootClusterKernel(kernel, {
  cpus, primaryCpus = Math.ceil(cpus / 2), memoryMiB, peer, attach, workerSource, signal, numa = false,
  log = console.error, onOutput, onProgress, bootTimeoutMs = 120_000,
}) {
  checkShape(cpus, primaryCpus, memoryMiB);
  if (typeof workerSource !== "string" || !workerSource) throw new TypeError("Missing cluster CPU worker source");
  if (primaryCpus > availableParallelism()) throw new RangeError("Primary host lacks the requested available cores");
  const channel = session(peer, signal);
  const localWorkers = [];
  const irqSlots = new Set();
  const handlers = new Map();
  let vm, pager, stopWaking, closed, bootError;
  let stopping = false;

  async function shutdown() {
    stopping = true;
    stopWaking?.();
    if (pager) channel.send({ type: "stop" });
    try {
      await Promise.all(localWorkers.map(stop => stop()));
      await pager?.close();
    } finally {
      channel.close();
    }
  }

  try {
    const hello = await channel.receive();
    expect(hello, "ready");
    if (hello.digest !== sha256(kernel)) throw new Error("Hosts supplied different kernel images");
    if (cpus - primaryCpus > hello.cores) throw new RangeError("Secondary host lacks the requested available cores");
    if (memoryMiB > hello.maxMemoryMiB) throw new RangeError("Guest exceeds secondary memory budget");
    const t0 = now();
    channel.send({ type: "clock" });
    const sample = await channel.receive();
    expect(sample, "clock");
    const clockOffset = sample.time - (t0 + now()) / 2;
    const module = await loadKernelModule(kernel, { smp: true });
    if (!moduleIsMemory64(module) && memoryMiB > 4096) throw new RangeError("More than 4 GiB requires a memory64 SMP kernel");

    async function receiveCpuEvents() {
      while (!stopping) {
        const m = await channel.receive();
        if (m.type === "console") {
          const bytes = Buffer.from(m.bytes, "base64");
          onOutput?.(bytes);
          vm.emit(bytes);
          continue;
        }
        expect(m, "cpu");
        const listener = handlers.get(m.cpu);
        if (!listener) throw new Error(`Message from unassigned CPU ${m.cpu}`);
        if (m.event.t === "err") m.event.bytes = Buffer.from(m.event.bytes, "base64");
        if (m.event.t === "running") log(`[fabric] CPU ${m.cpu} instantiated on ${hello.host}`);
        listener.message(m.event);
      }
    }

    vm = await createKernelOn({
      ...platform,
      spawnCpu(init) {
        try {
          if (!vm) throw new Error("Secondary started before the boot CPU");
          const profile = Number(vm.kernel.exports.kw_prof?.value);
          if (!Number.isSafeInteger(profile) || new DataView(init.memory.buffer).getUint32(profile, true) !== 2) {
            throw new Error("Kernel lacks the version 2 per-CPU IRQ address table");
          }
          const irqWordSlot = profile + 56 + init.cpu * 4;
          if (init.cpu < primaryCpus) {
            irqSlots.add(irqWordSlot);
            return {
              listen(h) { localWorkers.push(startWorker(workerSource, init, h.message, h.error)); },
              terminate() {},
            };
          }
          if (!pager) {
            pager = attach(init.memory, channel.fd, true);
            stopWaking = relayWakeups(init.memory, irqSlots, init.irqWord0);
            receiveCpuEvents().catch(error => { if (!stopping) vm.kernel.fatal(error.message); });
          }
          log(`[fabric] Starting CPU ${init.cpu} on ${hello.host}, RAM ${memoryMiB} MiB`);
          channel.send({
            type: "start", cpus, primaryCpus, memoryMiB, cpu: init.cpu, idle: init.idle.toString(),
            irqWord0: init.irqWord0, irqWordSlot, initFlag: init.initFlag,
            epochMs: init.epochMs + clockOffset, consoleBytes: init.console.byteLength,
          });
          // The guest ends all endpoints together. shutdown() joins the
          // workers before either pager releases its session.
          return { listen(h) { handlers.set(init.cpu, h); }, terminate() {} };
        } catch (error) {
          log(`[fabric] Could not start CPU ${init.cpu}: ${error.message}`);
          bootError = error;
          throw error;
        }
      },
    }, { kernel: module, worker: false, jit: false, cpus, memoryMiB, memoryFallbackMiB: [], signal, onOutput, onProgress, log,
      ...(numa && { cmdline: `${bundledBoot(module).cmdline ?? ""} kw.numa_split_cpu=${primaryCpus}`.trim() }),
    });
    closed = vm.exited.then(shutdown);
    closed.catch(() => {});
    const measurement = setInterval(() => {
      if (pager) log(`[fabric] Waiting for guest boot, pages ${JSON.stringify(pager.stats())}`);
    }, 5000);
    measurement.unref();
    try {
      const online = await Promise.race([
        vm.exec("cat", ["/sys/devices/system/cpu/online"], { signal, timeout: bootTimeoutMs }),
        vm.exited.then(exit => { throw bootError ?? new Error(`Guest exited during cluster boot: ${JSON.stringify(exit)}`); }),
      ]);
      if (bootError) throw bootError;
      if (numa) {
        const membership = await vm.exec("sh", ["-ec", "cat /sys/devices/system/node/node[01]/cpulist"],
          { signal, timeout: bootTimeoutMs });
        const range = (first, last) => first === last ? String(first) : `${first}-${last}`;
        if (membership.exitCode !== 0 || membership.stdout.trim() !==
            `${range(0, primaryCpus - 1)}\n${range(primaryCpus, cpus - 1)}`) {
          throw new Error("Requested NUMA topology requires the two-node guest kernel");
        }
      }
      if (online.exitCode !== 0 || online.stdout.trim() !== `0-${cpus - 1}` ||
          handlers.size !== cpus - primaryCpus || vm.memoryMiB !== memoryMiB) {
        throw new Error(`Guest reported CPUs '${online.stdout.trim()}' and ${vm.memoryMiB} MiB`);
      }
    } catch (error) {
      if (pager) log(`[fabric] Last pager counters ${JSON.stringify(pager.stats())}`);
      throw bootError ?? error;
    } finally {
      clearInterval(measurement);
    }
    vm.cluster = { primaryHost: hostname(), remoteHost: hello.host, primaryCpus, remoteCpus: cpus - primaryCpus, pager, closed };
    const stop = vm.stop.bind(vm);
    vm.stop = async (...args) => { const exit = await stop(...args); await closed; return exit; };
    return vm;
  } catch (error) {
    if (vm) { await vm.stop(); await closed; }
    else channel.close();
    throw error;
  }
}

export async function runClusterSecondary(kernel, {
  control, paging, attach, workerSource, signal, maxMemoryMiB = 256, log = console.error,
}) {
  if (typeof workerSource !== "string" || !workerSource) throw new TypeError("Missing cluster CPU worker source");
  const channel = session({ control, paging }, signal);
  const workers = [];
  const irqSlots = new Set();
  let memory, pager, output, stopWaking, primaryCpus, totalCpus;
  try {
    const module = await loadKernelModule(kernel, { smp: true });
    const memory64 = moduleIsMemory64(module);
    channel.send({ type: "ready", digest: sha256(kernel), host: hostname(), cores: availableParallelism(), maxMemoryMiB });
    expect(await channel.receive(), "clock");
    channel.send({ type: "clock", time: now() });
    for (;;) {
      const start = await channel.receive();
      if (start.type === "stop") break;
      expect(start, "start");
      checkShape(start.cpus, start.primaryCpus, start.memoryMiB);
      if (start.memoryMiB > maxMemoryMiB || start.cpus - start.primaryCpus > availableParallelism()) {
        throw new RangeError("Guest exceeds secondary host budget");
      }
      if (!memory) {
        primaryCpus = start.primaryCpus;
        totalCpus = start.cpus;
        memory = Kernel.newMemory(start.memoryMiB * 16, memory64, true);
        pager = attach(memory, channel.fd, false);
        log(`[fabric] ${hostname()} attached ${start.memoryMiB} MiB`);
        stopWaking = relayWakeups(memory, irqSlots);
        const ring = new ConsoleRing(new SharedArrayBuffer(start.consoleBytes));
        output = new ConsoleRingReader(ring, batch => {
          channel.send({ type: "console", bytes: Buffer.from(batch.bytes).toString("base64") });
        });
        output.start();
      }
      if (start.primaryCpus !== primaryCpus || start.cpus !== totalCpus ||
          start.memoryMiB * 1048576 !== memory.buffer.byteLength ||
          start.cpu !== primaryCpus + workers.length || start.cpu >= totalCpus) {
        throw new Error("Invalid remote vCPU placement");
      }
      irqSlots.add(start.irqWordSlot);
      const event = m => {
        if (m.t === "err") m = { ...m, bytes: Buffer.from(m.bytes).toString("base64") };
        if (["running", "fatal", "trap"].includes(m.t)) log(`[fabric] CPU ${start.cpu}: ${JSON.stringify(m)}`);
        channel.send({ type: "cpu", cpu: start.cpu, event: m });
      };
      workers.push(startWorker(workerSource, {
        cpu: start.cpu, cpus: totalCpus, idle: BigInt(start.idle),
        initFlag: start.initFlag, irqWord0: start.irqWord0, epochMs: start.epochMs,
        module, memory, memory64, jit: false, console: output.ring.buffer, consoleFull: "wait",
      }, event, error => event({ t: "fatal", msg: error.message })));
    }
  } catch (error) {
    if (!control.destroyed) channel.send({ type: "error", error: error.message });
    throw error;
  } finally {
    stopWaking?.();
    await Promise.all(workers.map(stop => stop()));
    output?.take();
    output?.stop();
    try { await pager?.close(); } finally { channel.close(); }
  }
  return pager;
}

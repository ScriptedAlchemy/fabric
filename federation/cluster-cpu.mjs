import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { bundledKernelUrl } from "unkernel/node";
import { createKernelOn, loadKernelModule, moduleIsMemory64 } from "#unkernel-core";
import { nodePlatform } from "#unkernel-platform";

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
    send(message) {
      control.write(JSON.stringify(message) + "\n");
    },
    async receive() {
      const { done, value } = await messages.next();
      if (done) throw new Error("Cluster CPU control channel closed");
      return JSON.parse(value);
    },
    close() {
      lines.close();
      control.end();
    },
  };
}

// Wasm wait queues belong to one V8 process. Linux records the interrupt in
// coherent memory before notifying and rechecks that word after a wake.
function relayWakeups(memory, getWord) {
  const words = new Int32Array(memory.buffer);
  let address;
  const timer = setInterval(() => {
    address ||= getWord();
    if (address) Atomics.notify(words, address / 4);
  }, 2);
  timer.unref();
  return () => clearInterval(timer);
}

function requireTwoCpus(cpus, memoryMiB) {
  if (cpus !== 2) throw new RangeError("The two-host prototype supports one vCPU per host");
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || memoryMiB >= 4096) {
    throw new RangeError("The two-host prototype requires 64–4095 MiB of guest memory");
  }
}

function requireMessage(message, type) {
  if (message.type !== type) throw new Error(message.error ?? `Expected cluster message ${type}`);
}

export async function bootClusterKernel(kernel, { cpus, memoryMiB, peer, attach, signal }) {
  requireTwoCpus(cpus, memoryMiB);
  const channel = session(peer, signal);
  let vm;
  let stopWaking;
  let stopped = false;
  let pager;
  try {
    const hello = await channel.receive();
    requireMessage(hello, "ready");
    if (hello.digest !== sha256(kernel)) throw new Error("Hosts supplied different kernel images");
    const t0 = now();
    channel.send({ type: "clock" });
    const sample = await channel.receive();
    requireMessage(sample, "clock");
    const clockOffset = sample.time - (t0 + now()) / 2;
    const module = await loadKernelModule(kernel, { smp: true });
    if (moduleIsMemory64(module)) throw new Error("The two-host prototype requires a wasm32 SMP kernel");
    let bootError;
    vm = await createKernelOn({
      ...platform,
      spawnCpu(init) {
        try {
          if (init.cpu !== 1 || !vm) throw new Error("Unexpected secondary startup");
          const profile = Number(vm.kernel.exports.kw_prof?.value);
          if (new DataView(init.memory.buffer).getUint32(profile, true) !== 2) {
            throw new Error("Kernel lacks the version 2 per-CPU IRQ address table");
          }
          pager = attach(init.memory, channel.fd, true);
          stopWaking = relayWakeups(init.memory, () => init.irqWord0);
          channel.send({
            type: "start", cpus, memoryMiB, cpu: init.cpu, idle: init.idle.toString(),
            irqWord0: init.irqWord0, irqWordSlot: profile + 56 + init.cpu * 4,
            initFlag: init.initFlag, epochMs: init.epochMs + clockOffset,
            consoleBytes: init.console.byteLength,
          });
          return {
            listen(handlers) {
              (async () => {
                while (!stopped) {
                  const m = await channel.receive();
                  requireMessage(m, "cpu");
                  if (m.event.t === "err") m.event.bytes = Buffer.from(m.event.bytes, "base64");
                  handlers.message(m.event);
                }
              })().catch(e => { if (!stopped) handlers.error(e); });
            },
            terminate() {
              stopped = true;
              stopWaking?.();
              channel.send({ type: "stop" });
            },
          };
        } catch (error) {
          bootError = error;
          throw error;
        }
      },
    }, { kernel: module, worker: false, jit: false, cpus, memoryMiB, memoryFallbackMiB: [], signal });
    const online = await vm.exec("cat", ["/sys/devices/system/cpu/online"], { signal });
    if (bootError) throw bootError;
    if (online.exitCode !== 0 || online.stdout.trim() !== "0-1" || vm.memoryMiB !== memoryMiB) {
      throw new Error(`Guest reported CPUs '${online.stdout.trim()}' and ${vm.memoryMiB} MiB`);
    }
    vm.exited.finally(() => { stopped = true; stopWaking?.(); channel.close(); });
    vm.cluster = { remoteHost: hello.host, pager };
    return vm;
  } catch (error) {
    if (vm) await vm.stop();
    stopped = true;
    stopWaking?.();
    channel.close();
    throw error;
  }
}

export async function runClusterSecondary(kernel, { control, paging, attach, signal, maxMemoryMiB = 256 }) {
  const channel = session({ control, paging }, signal);
  let cpu;
  let stopWaking;
  try {
    const module = await loadKernelModule(kernel, { smp: true });
    if (moduleIsMemory64(module)) throw new Error("The two-host prototype requires a wasm32 SMP kernel");
    channel.send({ type: "ready", digest: sha256(kernel), host: hostname() });
    requireMessage(await channel.receive(), "clock");
    channel.send({ type: "clock", time: now() });
    const start = await channel.receive();
    requireMessage(start, "start");
    requireTwoCpus(start.cpus, start.memoryMiB);
    if (start.memoryMiB > maxMemoryMiB) throw new RangeError("Guest exceeds secondary memory budget");
    const pages = start.memoryMiB * 16;
    const memory = new WebAssembly.Memory({ shared: true, initial: pages, maximum: pages });
    const pager = attach(memory, channel.fd, false);
    const words = new Uint32Array(memory.buffer);
    stopWaking = relayWakeups(memory, () => Atomics.load(words, start.irqWordSlot / 4));
    cpu = platform.spawnCpu({
      cpu: start.cpu, cpus: start.cpus, idle: BigInt(start.idle),
      initFlag: start.initFlag, irqWord0: start.irqWord0, epochMs: start.epochMs,
      module, memory, memory64: false, jit: false,
      console: new SharedArrayBuffer(start.consoleBytes), consoleFull: "post",
    });
    cpu.listen({
      message(event) {
        // CPU0 owns the console ring sequence. Preserve remote diagnostics
        // separately so CPU1 cannot introduce a duplicate sequence number.
        if (event.t === "out") {
          process.stderr.write(event.bytes);
        } else {
          if (event.t === "err") event = { ...event, bytes: Buffer.from(event.bytes).toString("base64") };
          channel.send({ type: "cpu", event });
        }
      },
      error(error) { channel.send({ type: "cpu", event: { t: "fatal", msg: error.message } }); },
    });
    requireMessage(await channel.receive(), "stop");
    return pager;
  } catch (error) {
    if (!control.destroyed) channel.send({ type: "error", error: error.message });
    throw error;
  } finally {
    cpu?.terminate();
    stopWaking?.();
    channel.close();
  }
}

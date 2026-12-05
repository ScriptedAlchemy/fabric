import { fabricMemoryShape, hasPlacementGlobals, minimumFabricMemoryMiB, residencyAbi } from "./fabric/kernel-info.mjs";
import irqWorkerSource from "./fabric/irq-worker.cjs?workerSource";
import { distributedSnapshotError } from "./fabric/errors.mjs";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism, hostname, loadavg } from "node:os";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { needsBanks } from "./fabric/banked.mjs";
import { Kernel } from "#unkernel-banked";
import { bundledKernelUrl } from "unkernel/node";
import { bundledBoot, createKernelOn, loadKernelModule, moduleIsMemory64 } from "#unkernel-core";
import { nodePlatform } from "#unkernel-platform";
import { ConsoleRing, ConsoleRingReader } from "../third_party/unkernel/js/core/console-ring.ts";

import { reservedCpuSlots } from "./fabric/cpu-slots.mjs";
import { checkCpuRequest, negotiateCpus } from "./fabric/cpus.mjs";
import { decodePageModel, openPageModel } from "./page-model.mjs";
import { legacyPolicyStride, memberIdentities, placementLayout, placementLoop, spillCost } from "./fabric/placement.mjs";
import { combineOwners, ownerSampler, regionPublisher, residencyViews } from "./fabric/region-owners.mjs";

const platform = nodePlatform(bundledKernelUrl);
const now = () => performance.timeOrigin + performance.now();
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function session({ control, paging }, signal) {
  // libuv must never read frames belonging to the native pager.
  paging.pause();
  paging._handle?.readStop();
  // A direct RDMA wire stands in for the socket; attach() accepts either.
  const fd = paging.wire ?? paging._handle?.fd;
  if (!paging.wire && (!Number.isInteger(fd) || fd < 0)) throw new Error("Expected a connected paging socket");
  control.setNoDelay();
  const lines = createInterface({ input: control, crlfDelay: Infinity, signal });
  const messages = lines[Symbol.asyncIterator]();
  return {
    fd,
    send(message) { control.write(JSON.stringify(message) + "\n"); },
    sendModel(type, pager) {
      const line = JSON.stringify({ type, weights: pager.exportModel().toString("base64") }) + "\n";
      return new Promise((resolve, reject) => control.write(line, error => error ? reject(error) : resolve()));
    },
    async receive() {
      const { done, value } = await messages.next();
      if (done) throw new Error("Cluster CPU control channel closed");
      return JSON.parse(value);
    },
    close() { lines.close(); control.end(); },
  };
}

function relayWakeups(memory, slots, irqWord0, onError) {
  const worker = new Worker(irqWorkerSource, { eval: true, name: "unkernel-irq-relay",
    workerData: { buffer: memory.buffer, slots, irqWord0 } });
  worker.once("error", onError);
  return () => worker.terminate();
}

// Other processes competing for this host during a measurement.
function otherWork() {
  try {
    let node = 0, bridges = 0;
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      if (name === "node") node++;
      else if (name === "rdma-link") bridges++;
    }
    return { otherNodeProcesses: node, rdmaBridges: bridges };
  } catch {
    return {};
  }
}

// One endpoint's receipt: pager counters, demand faults by kind, the hottest
// pages (five unless asked for more, at most 100) and this host's process CPU
// time. Fault counters reset on each call. Opt in once before the interval
// and again when reading it for a histogram with page, offset, reads, writes
// and fetched payloads attributed to the first pending fault.
export function endpointStats(pager, hottest = 5, faultOffsets = false) {
  const { faults = [], ...counters } = faultOffsets ? pager.stats(true, hottest, true) : pager.stats(true, hottest);
  if (!counters.hottest) {
    // Previously built native remotes return all nonempty rows.
    counters.readFaults = 0;
    counters.writeFaults = 0;
    for (const [, reads, writes] of faults) { counters.readFaults += reads; counters.writeFaults += writes; }
    counters.faultedPages = faults.length;
    counters.hottest = faults.sort((a, b) => b[1] + b[2] - a[1] - a[2]).slice(0, hottest);
  }
  const { user, system } = process.cpuUsage();
  return { host: hostname(), timeMs: now(), ...counters,
    cpuUserUs: user, cpuSystemUs: system, loadAverage1m: loadavg()[0], ...otherWork() };
}

export function checkShape(cpus, primaryCpus, memoryMiB) {
  if (cpus === undefined || primaryCpus === undefined) throw new RangeError("Both hosts need at least one vCPU");
  checkCpuRequest(cpus, primaryCpus, memoryMiB);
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
  cpus, primaryCpus, memoryMiB, restore, bundledCpuLimit, peer, attach, workerSource, signal, numa = false, residencyAffinity = false, placement, bootArgs: extraBootArgs = [], disks, modelPath, modelTransferFrom, jit: requestedJit,
  policy, capabilities, log = console.error, onOutput, onProgress, validateCpuGrant, bootTimeoutMs = 120_000,
}) {
  checkCpuRequest(cpus, primaryCpus, memoryMiB);
  if (modelTransferFrom !== undefined && modelPath === undefined) throw new Error("modelTransferFrom needs an existing modelPath");
  if (typeof residencyAffinity !== "boolean") throw new TypeError("Expected a boolean residency affinity option");
  if (!Array.isArray(extraBootArgs) || !extraBootArgs.every(arg => typeof arg === "string" && /^\S+$/.test(arg))) throw new TypeError("Expected bootArgs as an array of kernel arguments");
  if (placement !== undefined && (!["learned", "shadow"].includes(placement) || !residencyAffinity)) throw new TypeError('Expected placement "learned" or "shadow" together with residencyAffinity');
  if (requestedJit !== undefined && typeof requestedJit !== "boolean") throw new TypeError("Expected a boolean guest JIT option");
  if (typeof workerSource !== "string" || !workerSource) throw new TypeError("Missing cluster CPU worker source");
  if (primaryCpus > availableParallelism()) throw new RangeError("Primary host lacks the requested available cores");
  const channel = session(peer, signal);
  const localWorkers = [];
  const startingCpus = [];
  const handlers = new Map();
  const runningCpus = new Set();
  let vm, pager, stopWaking, closed, bootError;
  let stopping = false;
  let store, modelTimer, residencyTimer, spillTimer, residencyFailure, learner, owners, publisher, receiver, modelPending = false, bootReady = false;
  const modelStatus = { restored: false, checkpoints: 0 };
  const statsWaiters = new Map();
  let statsId = 0;

  // A function that asks the other members for their pagers' cumulative wait
  // counters and hands each to apply(member, { waitNs, waited }); it keeps one
  // request in flight.
  function remoteWaits(apply) {
    let asked = false;
    return () => {
      if (asked) return;
      asked = true;
      statsWaiters.set(++statsId, { resolve(counters) {
        asked = false;
        if (counters?.members) counters.members.forEach((m, i) => { if (m.stats) apply(m.member ?? 1 + i, m.stats); });
        else if (counters) apply(1, counters);
      } });
      channel.send({ type: "stats-request", id: statsId, counters: true });
    };
  }

  function saveModel(secondary) {
    store.save(pager.exportModel(), secondary, learner?.bytes());
    modelStatus.checkpoints++;
  }

  async function shutdown(exit) {
    stopping = true;
    for (const waiter of statsWaiters.values()) waiter.reject?.(new Error("The fabric guest stopped before returning stats"));
    statsWaiters.clear();
    await stopWaking?.();
    clearInterval(modelTimer);
    clearInterval(residencyTimer);
    clearInterval(spillTimer);
    owners?.stop();
    const finalModel = Boolean(store && pager && bootReady &&
      (exit.kind === "stopped" || (exit.kind === "halt" && exit.code === 0)));
    try {
      if (pager) channel.send({ type: "stop", finalModel });
      await Promise.all(localWorkers.map(stop => stop()));
      await pager?.close();
      if (finalModel) saveModel(await receiver);
    } finally {
      store?.close();
      store = undefined;
      channel.close();
    }
  }

  try {
    const hello = await channel.receive();
    expect(hello, "ready");
    const observe = policy?.ownership === "logistic" && policy.speculativeOwnership === false;
    if (observe && hello.observeOwnership !== 1) throw new Error("A fabric member lacks observation-only ownership");
    if (restore && hello.resumeControl !== 1) throw new Error("A fabric member lacks vCPU restore support");
    const jit = requestedJit ?? (hello.jitControl === 1);
    if (jit && hello.jitControl !== 1) throw new Error("Secondary lacks guest JIT control");
    const digest = sha256(kernel);
    if (needsBanks(memoryMiB) && hello.bankedMemory !== 1) throw new Error("A fabric member lacks banked memory support");
    if (hello.digest !== digest && hello.companionDigest !== digest) throw new Error("Hosts supplied different kernel images");
    if (policy !== undefined && JSON.stringify(hello.policy) !== JSON.stringify(policy)) {
      throw new Error(`Hosts run different page policies: ${JSON.stringify(policy)} and ${JSON.stringify(hello.policy)}`);
    }
    if (policy?.compression === "lz4" && !(hello.capabilities?.lz4 && capabilities?.lz4?.available)) {
      throw new Error("LZ4 page compression needs liblz4.so.1 on both hosts");
    }
    const reserved = hello.reserved ?? [];
    const layoutMembers = hello.members && [...hello.members, ...reserved];
    const capacity = hello.cores + reserved.reduce((sum, m) => sum + m.count, 0);
    ({ cpus, primaryCpus } = negotiateCpus(cpus, primaryCpus ?? (hello.members && cpus !== undefined ? cpus - capacity : undefined), availableParallelism(), capacity));
    checkCpuRequest(cpus, primaryCpus, memoryMiB);
    validateCpuGrant?.({ cpus, primaryCpus, host: hello.host, capabilities: hello.capabilities });
    const bootCpus = primaryCpus + (hello.members ? hello.cores : cpus - primaryCpus);
    if (hello.members && cpus - primaryCpus !== capacity) throw new RangeError("Requested vCPUs differ from the admitted member layout");
    if (bundledCpuLimit && cpus > bundledCpuLimit) {
      throw new RangeError(`The bundled kernel supports ${bundledCpuLimit} CPUs; this guest needs ${cpus}. Build the remote with a larger SMP kernel.`);
    }
    if (memoryMiB > hello.maxMemoryMiB) throw new RangeError("Guest exceeds secondary memory budget");
    if ((modelPath !== undefined || policy?.latencyAware) && hello.modelFormat !== 3) {
      throw new Error("A fabric member lacks the current online resource model format");
    }
    if (modelPath !== undefined) {
      if (policy && policy.ownership !== "logistic") throw new Error("modelPath requires logistic ownership on both hosts");
      if (hello.pageModel !== 1) throw new Error("Secondary lacks page model checkpoint support");
      store = openPageModel(modelPath, { kernel: digest, cpus, primaryCpus, memoryMiB, numa, members: layoutMembers }, { resumePlacement: placement === "learned", modelTransferFrom });
      modelStatus.restored = Boolean(store.seed && !store.transfer);
      if (store.transfer) modelStatus.transfer = store.transfer;
      log(`[fabric] Page model ${store.transfer ? "transferred portable ownership coefficients" : store.seed ? "restored" : "cold"}: ${modelPath}`);
    }
    const t0 = now();
    channel.send({ type: "clock", digest });
    const sample = await channel.receive();
    expect(sample, "clock");
    const clockOffset = sample.time - (t0 + now()) / 2;
    const module = await loadKernelModule(kernel, { smp: true, memoryMiB });
    const globals = new Set(WebAssembly.Module.exports(module).filter(e => e.kind === "global").map(e => e.name));
    // One memory node per member. Without kw_fabric_members the kernel's owner
    // table has two signed nodes and every leaf shares node 1.
    const nway = globals.has("kw_fabric_members"), members = 1 + (layoutMembers?.length ?? 1);
    if (numa && nway && !globals.has("kw_fabric_layout") && members > legacyPolicyStride) throw new RangeError(`This kernel supports at most ${legacyPolicyStride} NUMA members`);
    if (numa || reserved.length) {
      const shape = fabricMemoryShape(module);
      if (shape) {
        const grants = [primaryCpus, ...(layoutMembers?.map(m => m.count) ?? [cpus - primaryCpus])];
        const minimum = minimumFabricMemoryMiB(shape, numa ? grants : [cpus]);
        if (memoryMiB < minimum) throw new RangeError(`Fabric NUMA needs at least ${minimum} MiB for this kernel and CPU layout`);
      }
    }
    const memory64 = moduleIsMemory64(module);
    const abi = residencyAbi(globals, memory64);
    if (residencyAffinity && (!numa || !abi)) throw new Error("Residency affinity requires a matching NUMA residency kernel");
    if (residencyAffinity && memory64 && (hello.members || placement))
      throw new Error("Memory64 residency requires a direct two-host guest with fixed placement");
    if (residencyAffinity && hello.members && !nway) throw new Error("Residency affinity across a member group needs a kernel that exports kw_fabric_members");
    if (placement === "shadow" && (!globals.has("kw_fabric_shadow_abi") || !globals.has("kw_fabric_layout"))) throw new Error("The guest kernel lacks shadow placement support");
    if (placement && !hasPlacementGlobals(globals)) {
      throw new Error("Learned placement needs a residency kernel that exports kw_fabric_policy, kw_fabric_decisions and kw_fabric_members");
    }
    if (!memory64 && memoryMiB > 4096) throw new RangeError("More than 4 GiB requires a memory64 SMP kernel");

    async function receiveCpuEvents() {
      for (;;) {
        const m = await channel.receive();
        if (m.type === "page-model-final" && stopping && store) return decodePageModel(m.weights, layoutMembers?.length);
        if (m.type === "page-model" && modelPending) {
          modelPending = false;
          if (!stopping) {
            const weights = decodePageModel(m.weights, layoutMembers?.length);
            try { saveModel(weights); }
            catch (error) { log(`[fabric] Could not save page model: ${error.message}`); }
          }
          continue;
        }
        if (m.type === "stats") {
          statsWaiters.get(m.id)?.resolve(m.stats);
          statsWaiters.delete(m.id);
          continue;
        }
        if (stopping && (m.type === "cpu" || m.type === "console")) continue;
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
        if (m.event.t === "running") {
          runningCpus.add(m.cpu);
          log(`[fabric] CPU ${m.cpu} instantiated on ${hello.host}`);
        }
        listener.message(m.event);
      }
    }

    const bootArgs = [];
    if (numa) {
      bootArgs.push("kw.numa_split_cpu=" + primaryCpus);
      if (hello.members) bootArgs.push("kw.fabric_members=" + layoutMembers.map(m => primaryCpus + m.first).join(","));
    }
    if (reserved.length) bootArgs.push("maxcpus=" + bootCpus);
    // Kernel arguments the caller adds, such as an experiment's switch.
    bootArgs.push(...extraBootArgs);
    vm = await createKernelOn({
      ...platform,
      spawnCpu: function spawnCpu(init) {
        // kw_resume requests every secondary before createKernelOn returns its handle.
        if (restore && !bootReady && init.cpu >= bootCpus) {
          bootError = new Error(`Saved CPU ${init.cpu} is online but the destination has no admitted provider for it`);
          throw bootError;
        }
        if (!vm) return { listen(h) { startingCpus.push(() => spawnCpu(init).listen(h)); }, terminate() {} };
        if (restore && bootReady) init = { ...init, resume: false };
        try {
          if (init.jit !== jit) throw new Error("vCPU JIT mode differs from boot CPU configuration");
          const profile = Number(vm.kernel.exports.kw_prof?.value);
          if (!Number.isSafeInteger(profile) || new DataView(init.memory.buffer).getUint32(profile, true) !== 2) {
            throw new Error("Kernel lacks the version 2 per-CPU IRQ address table");
          }
          const irqWordSlot = profile + 56 + init.cpu * 4;
          if (init.cpu < primaryCpus) {
            return {
              listen(h) { localWorkers.push(startWorker(workerSource, init, h.message, h.error)); },
              terminate() {},
            };
          }
          if (!pager) {
            const backing = init.memoryBanks?.length > 1 ? init.memoryBanks : init.memory;
            pager = store?.seed ? attach(backing, channel.fd, true, store.seed.primary) : attach(backing, channel.fd, true);
            const spill = spillCost(init.memory, vm.kernel.exports);
            if (spill) {
              // Once a second the kernel learns how long each member has waited for memory.
              const ask = remoteWaits((member, stats) => spill.wait(member, stats.waitNs));
              spillTimer = setInterval(() => {
                if (stopping) return;
                try {
                  spill.wait(0, pager.stats().waitNs);
                  ask();
                } catch (error) {
                  clearInterval(spillTimer);
                  log(`[fabric] Stopped reporting waits to the guest: ${error.message}`);
                }
              }, 1000);
              spillTimer.unref();
            }
            if (residencyAffinity) {
              if (typeof pager.residency !== "function") throw new Error("The primary pager lacks residency sampling");
              const buffers = init.memoryBanks?.length > 1 ? init.memoryBanks.map(bank => bank.buffer) : init.memory.buffer;
              const { table, epoch } = residencyViews(buffers, vm.kernel.exports, memoryMiB * 16, abi);
              publisher = regionPublisher(table);
              const layout = abi === "members32" ? placementLayout(init.memory, vm.kernel.exports, members, placement === "shadow") : undefined;
              if (restore) {
                // The snapshot can contain owner hints and an enabled price model from its previous hosts.
                Atomics.store(epoch, 0, 0);
                if (layout && !placement) Atomics.store(new Uint32Array(init.memory.buffer, layout.policy, 1), 0, 0);
              }
              if (nway && hello.members) owners = ownerSampler({ regionOwners: peer.regionOwners, leaves: layoutMembers.length, layout: JSON.stringify(layoutMembers) });
              if (placement) {
                learner = placementLoop({ memory: init.memory, ...layout, seed: store?.placement, shadowOnly: placement === "shadow",
                  identities: memberIdentities([hostname(), ...(layoutMembers?.map(m => m.reserved ? "slot:" + m.slot : m.host) ?? [hello.host])]) });
                if (placement === "shadow") learner.tick();
              }
              const askLearnerWaits = remoteWaits((member, stats) => learner.wait(member, stats));
              residencyTimer = setInterval(() => {
                try {
                  const native = pager.residency();
                  publisher.publish(abi === "pair32" ? native : owners ? owners.tick(native) : combineOwners(native));
                  if (learner && !stopping) {
                    learner.wait(0, pager.stats());
                    learner.tick();
                    askLearnerWaits();
                  }
                  Atomics.add(epoch, 0, 1);
                } catch (error) {
                  clearInterval(residencyTimer);
                  Atomics.store(epoch, 0, 0);
                  residencyFailure = error.message;
                  log(`[fabric] Disabled residency sampling: ${error.message}`);
                }
              }, 2000);
              residencyTimer.unref();
            }
            const slots = Array.from({ length: primaryCpus - 1 }, (_, i) => profile + 56 + (i + 1) * 4);
            stopWaking = relayWakeups(init.memory, slots, init.irqWord0, error => vm.kernel.fatal(error.message));
            receiver = receiveCpuEvents();
            receiver.catch(error => { if (!stopping) vm.kernel.fatal(error.message); });
          }
          log(`[fabric] Starting CPU ${init.cpu} on ${hello.host}, RAM ${memoryMiB} MiB`);
          channel.send({
            type: "start", cpus, primaryCpus, memoryMiB, ...(observe && { observeOwnership: 1 }), resume: init.resume, jit: init.jit, cpu: init.cpu, idle: init.idle.toString(),
            irqWord0: init.irqWord0, irqWordSlot, initFlag: init.initFlag,
            epochMs: init.epochMs + clockOffset, consoleBytes: init.console.byteLength,
            ...(init.cpu === primaryCpus && store && { pageModel: 1, modelSeed: store.seed?.secondary.toString("base64") }),
          });
          if (init.cpu === (hello.members ? bootCpus - 1 : primaryCpus) && store) {
            if (typeof pager.exportModel !== "function") throw new Error("Primary pager lacks model export");
            modelTimer = setInterval(() => {
              if (modelPending || stopping || (store.transfer && !bootReady)) return;
              modelPending = true;
              channel.send({ type: "page-model-request" });
            }, 15000);
            modelTimer.unref();
          }
          // The guest ends all endpoints together. shutdown() joins the
          // workers before either pager releases its session.
          return { listen(h) { handlers.set(init.cpu, h); }, terminate() {} };
        } catch (error) {
          log(`[fabric] Could not start CPU ${init.cpu}: ${error.message}`);
          bootError = error;
          throw error;
        }
      },
    }, { kernel: module, restore, worker: false, jit, cpus, memoryMiB, memoryFallbackMiB: [], disks, signal, onOutput, onProgress, log,
      ...(bootArgs.length && { cmdline: [bundledBoot(module).cmdline, ...bootArgs].filter(Boolean).join(" ") }),
    });
    closed = vm.exited.then(shutdown);
    closed.catch(() => {});
    for (const start of startingCpus.splice(0)) start();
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
      if (reserved.length && restore) {
        const cmdline = await vm.exec("cat", ["/proc/cmdline"], { signal, timeout: bootTimeoutMs });
        const saved = cmdline.stdout.trim().split(/\s+/).findLast(arg => arg.startsWith("kw.fabric_members="));
        const expected = numa ? "kw.fabric_members=" + layoutMembers.map(member => primaryCpus + member.first).join(",") : undefined;
        if (cmdline.exitCode || saved !== expected) {
          throw new Error("The destination CPU ranges differ from the NUMA ranges in the saved guest");
        }
      }
      if (numa) {
        const membership = await vm.exec("sh", ["-ec", 'i=0; while [ -r /sys/devices/system/node/node$i/cpulist ]; do echo "$i:$(cat /sys/devices/system/node/node$i/cpulist)"; i=$((i+1)); done'],
          { signal, timeout: bootTimeoutMs });
        const range = (first, last) => first === last ? String(first) : `${first}-${last}`;
        const root = `0:${range(0, primaryCpus - 1)}`;
        const spec = nway && layoutMembers ? layoutMembers : [{ first: 0, count: cpus - primaryCpus }];
        const nodes = membership.stdout.trim().split("\n");
        if (membership.exitCode || nodes.length !== spec.length + 1 || nodes[0] !== root || spec.some((m, i) => {
          const prefix = `${i + 1}:`;
          return nodes[i + 1] !== prefix + range(primaryCpus + m.first, primaryCpus + m.first + m.count - 1) && !(m.reserved && nodes[i + 1] === prefix);
        })) throw new Error("Requested NUMA topology requires the fabric NUMA guest kernel");
      }
      if (reserved.length) {
        const capable = await vm.exec("sh", ["-ec", 'test -w /proc/kw_cpu_online && cat /sys/devices/system/cpu/present'], { signal, timeout: bootTimeoutMs });
        if (capable.exitCode || capable.stdout.trim() !== `0-${cpus - 1}`) throw new Error("Guest lacks reserved CPU bring-up");
      }
      if (online.exitCode !== 0 || online.stdout.trim() !== `0-${bootCpus - 1}` ||
          handlers.size !== bootCpus - primaryCpus || vm.memoryMiB !== memoryMiB) {
        throw new Error(`Guest reported CPUs '${online.stdout.trim()}' and ${vm.memoryMiB} MiB`);
      }
    } catch (error) {
      if (pager) log(`[fabric] Last pager counters ${JSON.stringify(pager.stats())}`);
      throw bootError ?? error;
    } finally {
      clearInterval(measurement);
    }
    bootReady = true;
    // Both endpoints' counters, the secondary's over the control stream.
    async function stats({ hottest, faultOffsets = false } = {}) {
      if (hottest !== undefined && (!Number.isInteger(hottest) || hottest < 0 || hottest > 100)) throw new RangeError("Expected 0..100 hot pages");
      if (typeof faultOffsets !== "boolean") throw new TypeError("Expected a boolean faultOffsets option");
      if (stopping) throw new Error("The fabric guest is stopping");
      const id = ++statsId;
      const remote = Promise.withResolvers();
      statsWaiters.set(id, remote);
      try {
        channel.send({ type: "stats-request", id, ...(hottest !== undefined && { hottest }), ...(faultOffsets && { faultOffsets }) });
        return { primary: endpointStats(pager, hottest, faultOffsets), secondary: await remote.promise,
          ...(publisher && { residency: { abi, regions: memoryMiB * 16, ...publisher.stats(), ...(residencyFailure && { error: residencyFailure }) } }) };
      } finally { statsWaiters.delete(id); }
    }
    const active = hello.members?.map(m => ({ ...m, first: m.first + primaryCpus }));
    const slots = reserved.length ? reservedCpuSlots({ vm, peer, reserved, active, primaryCpus, bootTimeoutMs,
      bindMember: (member, host, slot) => learner?.bind(member, host ? JSON.stringify([slot, host]) : "slot:" + slot),
      workersRunning: async ids => {
        if (ids.some(cpu => !runningCpus.has(cpu))) await stats();
        return ids.every(cpu => runningCpus.has(cpu));
      },
    }) : undefined;
    const snapshot = vm.snapshot.bind(vm);
    vm.snapshot = async (options = {}) => {
      if (options.commit || options.hold) throw distributedSnapshotError();
      const capture = async () => {
        const captured = await snapshot(options);
        if (options.stop) await vm.stop();
        return captured;
      };
      return slots ? slots.withStableCpus(capture) : capture();
    };
    vm.cluster = { ...(slots && { addLeaf: slots.addLeaf, onlineLeaf: slots.onlineLeaf }),
      ...(store && { model: modelStatus }), ...(learner && { placement: { stats: () => ({ ...learner.stats(), publication: publisher.stats(), ...(owners && { owners: owners.stats() }) }), strata: learner.strata } }), primaryHost: hostname(), get remoteHost() { return active ? active.map(m => m.host).join(", ") : hello.host; }, primaryCpus,
      get remoteCpus() { return active ? active.reduce((sum, m) => sum + m.count, 0) : cpus - primaryCpus; },
      remoteCapabilities: hello.capabilities, members: active, policy, pager, stats, closed };
    const stop = vm.stop.bind(vm);
    vm.stop = async (...args) => { const exit = await stop(...args); await closed; return exit; };
    return vm;
  } catch (error) {
    if (vm) { await vm.stop(); await closed; }
    else {
      clearInterval(modelTimer);
      store?.close();
      channel.close();
    }
    throw error;
  }
}

export async function runClusterSecondary(kernel, {
  control, paging, attach, workerSource, signal, companion, maxMemoryMiB = 256, policy, capabilities, log = console.error,
}) {
  if (typeof workerSource !== "string" || !workerSource) throw new TypeError("Missing cluster CPU worker source");
  const channel = session({ control, paging }, signal);
  const workers = [];
  let memory, memoryBanks, module, memory64, allocatedMiB, pager, output, stopWaking, primaryCpus, totalCpus, memberFirst, memberCount, guestJit, modelEnabled = false, finalModel = false;
  try {
    const digest = sha256(kernel);
    channel.send({ type: "ready", bankedMemory: 1, companionDigest: companion?.digest, lateAdmission: 1, observeOwnership: 1, resumeControl: 1, cpuRanges: 1, digest, modelFormat: 3, pageModel: 1, jitControl: 1, host: hostname(), cores: availableParallelism(), maxMemoryMiB,
      policy, capabilities: capabilities && { hardwareModel: capabilities.hardwareModel, platform: capabilities.host, coherentPaging: capabilities.coherentPaging?.backend, userfaultfd: capabilities.userfaultfd?.available === true, lz4: capabilities.lz4?.available === true,
        threadIds: capabilities.userfaultfd?.threadIds === true } });
    const clock = await channel.receive();
    expect(clock, "clock");
    if (clock.digest && clock.digest !== digest) {
      if (clock.digest !== companion?.digest) throw new Error("The primary requested a different kernel image");
      kernel = await companion.read();
      if (sha256(kernel) !== clock.digest) throw new Error("The remote memory64 kernel digest differs");
    }
    channel.send({ type: "clock", time: now() });
    for (;;) {
      const start = await channel.receive();
      if (start.type === "stop") {
        finalModel = modelEnabled && start.finalModel === true;
        break;
      }
      if (start.type === "stats-request") {
        // A counters request leaves the per-phase fault profile unread.
        let stats = null;
        if (pager && start.counters) {
          const { waitNs, waited } = pager.stats();
          stats = { waitNs, waited };
        } else if (pager) {
          stats = { ...endpointStats(pager, start.hottest, start.faultOffsets === true), workerCpus: workers.map((_, i) => memberFirst + i) };
        }
        channel.send({ type: "stats", id: start.id, stats });
        continue;
      }
      if (start.type === "page-model-request" && modelEnabled) {
        await channel.sendModel("page-model", pager);
        continue;
      }
      const preparing = start.type === "prepare-member";
      if (preparing && memory) throw new Error("Fabric member already prepared");
      if (!preparing) expect(start, "start");
      checkShape(start.cpus, start.primaryCpus, start.memoryMiB);
      const jit = start.jit === undefined ? false : start.jit;
      if (typeof jit !== "boolean") throw new TypeError("Expected a boolean remote vCPU JIT option");
      const first = start.memberFirst ?? start.primaryCpus, count = start.memberCount ?? start.cpus - start.primaryCpus;
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < start.primaryCpus || count < 1 ||
          first + count > start.cpus || count > availableParallelism() || start.memoryMiB > maxMemoryMiB) {
        throw new RangeError("Guest exceeds secondary host budget");
      }
      if (!memory) {
        primaryCpus = start.primaryCpus;
        totalCpus = start.cpus;
        memberFirst = first;
        memberCount = count;
        guestJit = jit;
        allocatedMiB = start.memoryMiB;
        module = await loadKernelModule(kernel, { smp: true, memoryMiB: allocatedMiB });
        memory64 = moduleIsMemory64(module);
        memoryBanks = Kernel.newMemoryBanks({ memoryMiB: allocatedMiB, memory64, shared: true });
        memory = memoryBanks[0];
        if (policy?.ownership === "logistic" && policy.speculativeOwnership === false && start.observeOwnership !== 1) {
          throw new Error("The primary lacks observation-only ownership");
        }
        modelEnabled = start.pageModel === 1;
        const seed = modelEnabled && start.modelSeed !== undefined ? decodePageModel(start.modelSeed) : undefined;
        const backing = memoryBanks.length > 1 ? memoryBanks : memory;
        pager = seed ? attach(backing, channel.fd, false, seed) : attach(backing, channel.fd, false);
        if (modelEnabled && typeof pager.exportModel !== "function") throw new Error("Secondary pager lacks model export");
        log(`[fabric] ${hostname()} attached ${start.memoryMiB} MiB`);
      }
      if (jit !== guestJit || start.primaryCpus !== primaryCpus || start.cpus !== totalCpus ||
          start.memoryMiB !== allocatedMiB ||
          first !== memberFirst || count !== memberCount || start.cpu !== memberFirst + workers.length || workers.length >= memberCount) {
        throw new Error("Invalid remote vCPU placement");
      }
      if (preparing) {
        channel.send({ type: "member-prepared" });
        continue;
      }
      if (!workers.length) {
        const slots = Array.from({ length: count }, (_, i) => start.irqWordSlot + i * 4);
        stopWaking = relayWakeups(memory, slots, 0, error => control.destroy(error));
        const ring = new ConsoleRing(new SharedArrayBuffer(start.consoleBytes));
        output = new ConsoleRingReader(ring, batch => {
          channel.send({ type: "console", bytes: Buffer.from(batch.bytes).toString("base64") });
        });
        output.start();
      }
      const event = m => {
        if (m.t === "err") m = { ...m, bytes: Buffer.from(m.bytes).toString("base64") };
        if (["running", "fatal", "trap"].includes(m.t)) log(`[fabric] CPU ${start.cpu}: ${JSON.stringify(m)}`);
        channel.send({ type: "cpu", cpu: start.cpu, event: m });
      };
      workers.push(startWorker(workerSource, {
        cpu: start.cpu, cpus: totalCpus, resume: start.resume === true, idle: BigInt(start.idle),
        initFlag: start.initFlag, irqWord0: start.irqWord0, epochMs: start.epochMs,
        module, memory, memory64, memoryBanks, jit: guestJit, console: output.ring.buffer, consoleFull: "wait",
      }, event, error => event({ t: "fatal", msg: error.message })));
    }
  } catch (error) {
    if (!control.destroyed) channel.send({ type: "error", error: error.message });
    throw error;
  } finally {
    await stopWaking?.();
    await Promise.all(workers.map(stop => stop()));
    output?.take();
    output?.stop();
    try {
      await pager?.close();
      if (finalModel) await channel.sendModel("page-model-final", pager);
    } finally { channel.close(); }
  }
  return pager;
}

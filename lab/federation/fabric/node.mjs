import { availableParallelism, hostname } from "node:os";
import { kernelAsset, needsBanks } from "../../../federation/fabric/banked.mjs";
import { createKernel as createSingleMemoryKernel, loadBytes } from "unkernel";
import { bootClusterKernel, endpointStats, runClusterSecondary } from "../cluster-cpu.mjs";
import { readAsset, readTextAsset } from "../../../federation/fabric/assets.mjs";
import { probeCapabilities, requireCapabilities } from "./capabilities.mjs";
import { kernelSupportsCpuOnline } from "../../../federation/fabric/kernel-info.mjs";
import { CpuOnlineError, onlineCpu, onlineCpusCmdline } from "../../../federation/fabric/cpu-online.mjs";
import { checkCpuRequest } from "./cpus.mjs";
import { FabricUnavailableError } from "../../../federation/fabric/errors.mjs";
import { loadAddon } from "../../../federation/fabric/native.mjs";
import { fabricOwnership } from "./ownership.mjs";
import { negotiatedPagePolicy, normalizePolicy, pagerAttach, requiredCapabilities } from "./policy.mjs";
import { openGroupPeer } from "./group-peer.mjs";
import { openPeer } from "./transport.mjs";

export { probeCapabilities as capabilities };
export { runLinuxImage } from "../../../federation/fabric/linux-image.mjs";

export { FabricUnavailableError, readAsset };
export { remoteBase } from "../../../federation/fabric/assets.mjs";

export const hostName = hostname();

async function kernelBytes(kernel, base, memoryMiB) {
  if (kernel === undefined) return readAsset(kernelAsset(memoryMiB, "unkernel.wasm"), base);
  if (typeof kernel === "string" || kernel instanceof URL) return readAsset(String(kernel), base);
  if (kernel instanceof ArrayBuffer) return new Uint8Array(kernel);
  if (ArrayBuffer.isView(kernel)) return new Uint8Array(kernel.buffer, kernel.byteOffset, kernel.byteLength);
  throw new TypeError("A fabric kernel must be bytes, a URL or the remote's own unkernel.wasm");
}

// Probe, check every feature the requested shape uses, then resolve the
// pager addon this remote ships for the host.
async function prepare({ transport, policy: requested, directRdmaDefaults, assetBase: base, attach, modelPath }) {
  const policy = normalizePolicy(requested);
  const capabilities = await probeCapabilities({ base, rdma: transport?.kind === "rdma" ? transport : undefined });
  // A caller-supplied attach owns its pager, so it skips the userfaultfd probe.
  requireCapabilities(capabilities, [...requiredCapabilities(policy, capabilities), ...(transport?.kind === "rdma" ? ["rdma"] : [])]
    .filter(name => !(attach && (name === "userfaultfd" || name === "coherentPaging"))));
  const pager = attach ? undefined : await loadAddon("pager", { base });
  if (pager && !pager.exports) throw new FabricUnavailableError("pager", pager.reason);
  return { capabilities, onRoute(peer) {
    const effective = negotiatedPagePolicy(policy, directRdmaDefaults, peer);
    return { policy: effective, attach: attach ?? pagerAttach(pager.exports, effective, modelPath !== undefined) };
  } };
}

/**
 * A guest on this host. `cpus` CPUs are present; with `onlineCpus`, only that
 * many start online and vm.onlineCpu(n) adds the others while it runs.
 */
export async function boot(kernel, { cpus, onlineCpus, ...options } = {}) {
  if (options.restore === undefined) {
    cpus ??= availableParallelism();
    if (kernel === undefined && __UNKERNEL_BUNDLED_CPU_LIMIT__) cpus = Math.min(cpus, __UNKERNEL_BUNDLED_CPU_LIMIT__);
  }
  const memoryMiB = options.restore ? options.restore.memory.byteLength / 1048576 : options.memoryMiB;
  const createKernel = needsBanks(memoryMiB) ? (await import("#unkernel-banked")).createKernel : createSingleMemoryKernel;
  kernel ??= await readAsset(kernelAsset(memoryMiB, cpus > 1 && onlineCpus === undefined && !options.restore ? __UNKERNEL_BUNDLED_SMP_ASSET__ : "unkernel.wasm"));
  if (onlineCpus === undefined) {
    if (!options.restore) return createKernel({ ...options, kernel, worker: true, cpus });
    if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel);
    const supportsColdStart = kernelSupportsCpuOnline(kernel, { afterRestore: true });
    const vm = await createKernel({ ...options, kernel, worker: true, cpus });
    vm.onlineCpu = async cpu => {
      if (!supportsColdStart) throw new CpuOnlineError("unsupported", cpu, "adding an offline CPU after local restore needs a version-2 CPU-online kernel");
      return onlineCpu(vm, cpu);
    };
    return vm;
  }
  if (!(kernel instanceof WebAssembly.Module)) kernel = await loadBytes(kernel);
  const cmdline = onlineCpusCmdline({ cpus, onlineCpus, cmdline: options.cmdline, restore: options.restore }, kernel);
  const vm = await createKernel({ ...options, kernel, worker: true, cpus, cmdline });
  vm.onlineCpu = cpu => onlineCpu(vm, cpu);
  return vm;
}

/**
 * One Linux guest across the selected hosts. This host runs CPU 0 and
 * arbitrates page ownership. Returns an ordinary Unkernel VM with `vm.fabric`.
 */
export async function bootFabric(kernel, { cpus, memoryMiB, restore, signal, fabric }) {
  if (restore !== undefined) {
    const savedCpus = restore?.cpus ?? 1, savedMiB = restore?.memory?.byteLength / 1048576;
    if ((cpus !== undefined && cpus !== savedCpus) || (memoryMiB !== undefined && memoryMiB !== savedMiB)) {
      throw new RangeError("A resumed guest needs its saved CPU count and RAM size");
    }
    cpus = savedCpus;
    memoryMiB = savedMiB;
  }
  memoryMiB ??= 256;
  const { transport, assetBase: base, primaryCpus, numa, residencyAffinity, bootArgs, disks, modelPath, modelTransferFrom, jit, bootTimeoutMs, log, onOutput, onProgress, validateCpuGrant } = fabric;
  if (fabric.placement !== undefined) throw new TypeError("Select fixed residency with policy.placement or residencyAffinity");
  checkCpuRequest(cpus, primaryCpus, memoryMiB);
  const { capabilities, onRoute } = await prepare(fabric);
  const [bytes, workerSource] = await Promise.all([kernelBytes(kernel, base, memoryMiB), readTextAsset("worker/cluster-cpu-worker.js", base)]);
  if (fabric.reserve !== undefined && (!fabric.members || !Array.isArray(fabric.reserve) || !fabric.reserve.length)) throw new TypeError("CPU reservations need initial group members and at least one named slot");
  if (fabric.members && transport) throw new TypeError("Set the transport on each group member");
  const peer = fabric.members ? await openGroupPeer(fabric.members, { base, signal, reserve: fabric.reserve }) : await openPeer("primary", transport, { base, signal });
  const { policy, attach } = onRoute(peer);
  let vm;
  try {
    vm = await bootClusterKernel(bytes, {
      cpus, primaryCpus, memoryMiB, restore, signal, numa: policy.placement !== undefined || numa,
      residencyAffinity: policy.placement === undefined ? residencyAffinity : policy.placement !== "numa",
      ...(bootArgs && { bootArgs }),
      disks, modelPath, modelTransferFrom, jit, bootTimeoutMs, log, onOutput, onProgress, validateCpuGrant,
      bundledCpuLimit: kernel === undefined && base === undefined ? (memoryMiB > 4096 && __UNKERNEL_BANKED_IMAGE__ ? __UNKERNEL_BANKED_IMAGE__.cpus : __UNKERNEL_BUNDLED_CPU_LIMIT__) : undefined,
      peer: { control: peer.control, paging: peer.paging, regionOwners: peer.regionOwners, addLeaf: peer.addLeaf, abortLeaf: peer.abortLeaf }, attach, workerSource, policy, capabilities,
    });
  } catch (error) {
    await peer.close(error).catch(() => {});
    throw error;
  }
  let receipts;
  const closed = vm.cluster.closed.then(async () => { receipts = await peer.close(); return receipts; });
  closed.catch(() => {});
  const stop = vm.stop.bind(vm);
  vm.stop = async (...args) => { const exit = await stop(...args); await closed; return exit; };
  vm.fabric = {
    role: "primary", policy, capabilities, remoteCapabilities: vm.cluster.remoteCapabilities,
    transport: { kind: peer.kind, paging: peer.pagingPath, reason: peer.reason, offers: peer.offers, attempts: peer.attempts },
    ...(vm.cluster.members && { members: vm.cluster.members }),
    get hosts() { return { primary: vm.cluster.primaryHost, secondary: vm.cluster.remoteHost }; },
    get cpus() {
      const primary = [0, vm.cluster.primaryCpus - 1];
      const limit = vm.cluster.primaryCpus + vm.cluster.remoteCpus;
      if (!vm.cluster.addLeaf) return { primary, secondary: [vm.cluster.primaryCpus, limit - 1] };
      const ranges = vm.cluster.members.map(m => [m.first, m.first + m.count - 1]);
      return { primary, ranges, ...(ranges.at(-1)[1] === limit - 1 && { secondary: [vm.cluster.primaryCpus, limit - 1] }) };
    },
    ...(vm.cluster.addLeaf && {
      addLeaf: vm.cluster.addLeaf, onlineLeaf: vm.cluster.onlineLeaf,
      reserved: fabric.reserve.map(({ slot, cpus }) => ({ slot, cpus })),
    }),
    stats: vm.cluster.stats,
    ownership: fabricOwnership(vm.cluster.pager, policy, vm.cluster.model),
    get receipts() { return receipts; },
  };
  return vm;
}

/**
 * Lend this host's cores to a guest booted elsewhere. Resolves after the guest
 * stops with this endpoint's final counters and transport receipts.
 */
export async function joinFabric(kernel, { signal, fabric }) {
  const { transport, assetBase: base, maxMemoryMiB, log, onListening } = fabric;
  const { capabilities, onRoute } = await prepare(fabric);
  const [bytes, workerSource] = await Promise.all([kernelBytes(kernel, base), readTextAsset("worker/cluster-cpu-worker.js", base)]);
  const peer = await openPeer("secondary", transport, { base, signal, onListening });
  const { policy, attach } = onRoute(peer);
  let pager, receipts;
  try {
    pager = await runClusterSecondary(bytes, {
      control: peer.control, paging: peer.paging, attach, workerSource, signal, maxMemoryMiB, policy, capabilities, log,
      companion: kernel === undefined && __UNKERNEL_BANKED_IMAGE__ ? { digest: __UNKERNEL_BANKED_IMAGE__.digest, read: () => readAsset(__UNKERNEL_BANKED_IMAGE__.name, base) } : undefined,
    });
  } finally {
    receipts = await peer.close();
  }
  return { role: "secondary", policy, capabilities, transport: { kind: peer.kind, paging: peer.pagingPath, reason: peer.reason, offers: peer.offers, attempts: peer.attempts },
    stats: endpointStats(pager), receipts };
}

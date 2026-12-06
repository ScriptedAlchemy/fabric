// One command on a guest that lives only for that command. The guest is
// released on success, failure and abort, and the result names where it ran.
import { guestProbe, kernelCpuLimit, parseGuestProbe } from "./kernel-info.mjs";

// The remote's build records its bundled kernel's CPU limit; unbundled
// callers (tests) read it from the kernel they pass.
const bundledCpuLimit = typeof __UNKERNEL_BUNDLED_CPU_LIMIT__ === "undefined" ? undefined : __UNKERNEL_BUNDLED_CPU_LIMIT__;

function abortReason(signal) {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

/**
 * Where a guest's vCPUs and pages live, for results and diagnostics. `guest`
 * is what Linux itself reports (online CPUs, MemTotal), which can be less than
 * was asked: a kernel brings up at most its built CPU limit, and every present
 * CPU keeps about 9 MiB of emulator state in guest RAM. Present CPUs that are
 * not online (a boot with `onlineCpus`) are reported as reserved.
 */
export function placement(vm, { hostName, cpus, onlineCpus, memoryMiB, kernelCpuLimit, guest }) {
  memoryMiB = vm.memoryMiB ?? memoryMiB;
  const online = guest?.onlineCpus;
  const report = { requestedCpus: cpus ?? "available", ...(onlineCpus !== undefined && { requestedOnlineCpus: onlineCpus }),
    online: guest?.online, onlineCpus: online,
    ...(guest?.presentCpus !== undefined && { present: guest.present, presentCpus: guest.presentCpus, reservedCpus: guest.reservedCpus }),
    kernelCpuLimit, memoryMiB, linuxMemTotalMiB: guest?.linuxMemTotalMiB,
    ...(guest?.linuxMemTotalMiB !== undefined && memoryMiB !== undefined && { reservedMiB: memoryMiB - guest.linuxMemTotalMiB }),
    ...(cpus !== undefined && online !== undefined && online < (onlineCpus ?? cpus) && {
      limitedBy: kernelCpuLimit !== undefined && kernelCpuLimit < cpus
        ? `this kernel brings up at most ${kernelCpuLimit} CPUs` : `Linux brought ${online} of ${cpus} CPUs online` }) };
  if (!vm.fabric) {
    const count = online ?? vm.stats?.()?.cpus ?? cpus ?? 1;
    return { mode: "local", memoryMiB, transport: { kind: "none", reason: "one host" },
      hosts: [{ name: hostName, role: "local", cpus: [0, count - 1] }], guest: report };
  }
  const { hosts, cpus: split, transport } = vm.fabric;
  return { mode: "fabric", memoryMiB, transport: { kind: transport.kind, ...(transport.paging && { paging: transport.paging }), reason: transport.reason,
    ...(transport.attempts && { attempts: transport.attempts }) },
    hosts: [{ name: hosts.primary, role: "primary", cpus: split.primary }, ...(vm.fabric.members
      ? vm.fabric.members.map(({ host, first, count, link, paging }) => ({ name: host, role: "secondary", cpus: [first, first + count - 1], link, paging }))
      : [{ name: hosts.secondary, role: "secondary", cpus: split.secondary }])],
    guest: report };
}

/**
 * Boot, run `command`, stop. `boot(options)` is the machine's own boot.
 * options: cpus (default every available core: this host's, or what both
 * fabric hosts offer), onlineCpus (local guests: how many start online), memoryMiB (the host's default), kernel, fabric, input, env,
 * cwd, user, signal, onEvent({ type, ... }) for boot/booted/exec/stop.
 * Resolves to { exitCode, signal, stdout, stderr, placement, timing, fabric }.
 */
export async function runCommand(boot, hostName, command, args = [], options = {}) {
  if (typeof command !== "string" || !command) throw new TypeError("run() needs a command");
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw new TypeError("run() arguments must be strings");
  const { cpus, onlineCpus, memoryMiB, kernel, fabric, input, env, cwd, user, signal, onEvent = () => {} } = options;
  signal?.throwIfAborted();
  const emit = (type, value = {}) => { try { onEvent({ type, ...value }); } catch {} };
  const started = performance.now();
  const ms = from => Math.round(performance.now() - from);
  emit("boot", { cpus, memoryMiB, hosts: fabric ? 1 + (fabric.members?.length ?? 1) : 1 });
  const vm = await boot({ kernel, cpus, memoryMiB, signal, ...(onlineCpus !== undefined && { onlineCpus }), ...(fabric && { fabric }) });
  const bootMs = ms(started);
  let stopping, closeMembership;
  const finishMembership = async () => {
    const close = closeMembership;
    closeMembership = undefined;
    await close?.();
  };
  const stop = () => stopping ??= (async () => {
    const from = performance.now();
    emit("stop");
    await vm.stop();
    return ms(from);
  })();
  // An abort mid-boot is handled by boot; mid-exec, exec kills the program.
  const onAbort = () => { stop().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    const exec = async (file, list, options) => {
      try { return await vm.exec(file, list, { ...options, signal }); }
      catch (error) { throw signal?.aborted ? abortReason(signal) : error; }
    };
    // Ask Linux what it brought up rather than trusting the request.
    const cpuLimit = kernel === undefined ? bundledCpuLimit : kernelCpuLimit(kernel);
    const probe = async () => placement(vm, { hostName, cpus, onlineCpus, memoryMiB,
      guest: parseGuestProbe((await exec(...guestProbe)).stdout), kernelCpuLimit: cpuLimit });
    let where = await probe();
    closeMembership = options.onVm?.(vm);
    emit("booted", { bootMs, placement: where });
    signal?.throwIfAborted();
    emit("exec", { command, args });
    const beforeExec = vm.fabric?.policy?.measurePhases ? await vm.fabric.stats() : undefined;
    const execStarted = performance.now();
    const result = await exec(command, args, { input, env, cwd, user });
    const execMs = ms(execStarted);
    await finishMembership();
    const fabricInfo = vm.fabric && { policy: vm.fabric.policy, ...(beforeExec && { beforeExec }),
      stats: await vm.fabric.stats().catch(() => undefined) };
    if (vm.fabric?.placement || ["residency", "shadow"].includes(vm.fabric?.policy?.placement)) {
      const counters = await exec("cat", ["/proc/kwmove"]);
      const expected = vm.fabric.policy?.placement === "shadow" ? /\bshadow_decisions \d+/ : vm.fabric.placement ? /\bpolicy_decisions \d+/ : /\bresidency_samples \d+/;
      if (counters.exitCode !== 0 || !expected.test(counters.stdout)) throw new Error("Guest wake-up placement counters unavailable");
      fabricInfo.placement = { ...(vm.fabric.placement && { ...vm.fabric.placement.stats(), strata: vm.fabric.placement.strata() }),
        kwmove: Object.fromEntries([...counters.stdout.matchAll(/(\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)])) };
    }
    if (fabric?.reserve?.length) where = await probe();
    const stopMs = await stop();
    return { command, args, exitCode: result.exitCode, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
      placement: where, timing: { bootMs, execMs, stopMs, totalMs: ms(started) },
      ...(fabricInfo && { fabric: { ...fabricInfo, receipts: vm.fabric.receipts } }) };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // A failed command may leave admission waiting on the guest. Closing the
    // registration and stopping the guest together lets those waiters settle.
    await Promise.all([finishMembership().catch(() => {}), stop().catch(() => {})]);
  }
}

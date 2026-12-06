import type { KernelHandle, KernelSnapshot } from "unkernel";
export interface CpuOnlineResult {
  cpu: number;
  online: string;
  onlineCpus: number;
}

// Adding vCPUs to a running local guest. A guest boots with `cpus` present
// and `onlineCpus` online (maxcpus=), and vm.onlineCpu(n) brings a present,
// offline CPU online through the kernel's /proc/kw_cpu_online
// (kernel/experiments/fabric-cpu-online.patch). Add only: Linux keeps each
// task's stack on its CPU's host thread, so no CPU is ever taken away.
import { bundledCmdline, countCpuList } from "./kernel-info.ts";

const trigger = "/proc/kw_cpu_online";

type CpuOnlineCode = "unsupported" | "not-present" | "already-online" | "host-refused" | "failed";

export class CpuOnlineError extends Error {
  declare code: CpuOnlineCode;
  declare cpu: number;

  constructor(code: CpuOnlineCode, cpu: number, message: string) {
    super(`CPU ${cpu}: ${message}`);
    this.name = "CpuOnlineError";
    this.code = code;
    this.cpu = cpu;
  }
}

/**
 * The kernel command line for a boot with `onlineCpus` of `cpus` online: the
 * caller's cmdline, else the kernel's bundled one, with maxcpus= appended.
 * Undefined when onlineCpus is omitted, which leaves the boot unchanged.
 */
export function onlineCpusCmdline({ cpus, onlineCpus, cmdline, restore }: {
  cpus: number | undefined;
  onlineCpus?: number | undefined;
  cmdline?: string | undefined;
  restore?: KernelSnapshot | undefined;
}, kernel: unknown) {
  if (onlineCpus === undefined) return undefined;
  if (restore !== undefined) throw new RangeError("onlineCpus applies to a fresh boot; a snapshot keeps its online CPUs");
  if (!Number.isSafeInteger(onlineCpus) || onlineCpus < 1 || onlineCpus > (cpus ?? NaN)) {
    throw new RangeError(`onlineCpus must be an integer from 1 to cpus (${cpus})`);
  }
  const base = cmdline ?? bundledCmdline(kernel);
  if (base === undefined) throw new TypeError("onlineCpus needs a cmdline: this kernel bundles none");
  return `${base} maxcpus=${onlineCpus}`;
}

const failures: [RegExp, CpuOnlineCode, string][] = [
  [/No such device/, "not-present", "not a present CPU of this guest"],
  [/already in progress/, "already-online", "already online"],
  [/Function not implemented|I\/O error/, "host-refused", "the host did not start it"],
];

/** Bring present CPU `cpu` online; resolves with what Linux then reports online. */
export async function onlineCpu(vm: Pick<KernelHandle, "exec">, cpu: number): Promise<CpuOnlineResult> {
  if (!Number.isSafeInteger(cpu) || cpu < 0) throw new RangeError("onlineCpu() needs a CPU number");
  const result = await vm.exec("sh", ["-c",
    `[ -e ${trigger} ] || exit 3; echo ${cpu} > ${trigger} || exit 4; cat /sys/devices/system/cpu/online`]);
  if (result.exitCode === 3) throw new CpuOnlineError("unsupported", cpu, `this kernel has no ${trigger} (build it with scripts/build-kernel.sh --cpu-online)`);
  if (result.exitCode !== 0) {
    const [, code, message] = failures.find(([pattern]) => pattern.test(result.stderr)) ?? [undefined, "failed", result.stderr.trim()];
    throw new CpuOnlineError(code, cpu, message);
  }
  const online = result.stdout.trim();
  if (!cpuListHas(online, cpu)) throw new CpuOnlineError("failed", cpu, `Linux reports ${online} online after the write`);
  return { cpu, online, onlineCpus: countCpuList(online) };
}

function cpuListHas(list: string, cpu: number) {
  return list.split(",").some(part => {
    const [first = NaN, last = first] = part.split("-").map(Number);
    return cpu >= first && cpu <= last;
  });
}

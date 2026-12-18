import { boot, run } from "unkernel_remote/machine";

export function bootWithKernel(kernel: Uint8Array) {
  return boot({ kernel, cpus: 1 });
}

export function rejectInvalidCpuCount() {
  // @ts-expect-error The machine accepts a numeric CPU count.
  return run("uname", [], { cpus: "two" });
}

export async function spanCommands() {
  const { openSpan } = await import("unkernel_remote/span");
  await using span = await openSpan({ providers: ["alpha", "beta"], cpus: 5, memoryMiB: 1024 });
  const first = await span.run("sh", ["-c", "true"], { onStdout: async (chunk: Uint8Array) => { void chunk.byteLength; } });
  const names: string[] = first.processes.map(record => record.provider.name);
  // @ts-expect-error A span's vCPU count is a number.
  await openSpan({ cpus: "five" });
  const exit: number | null = first.exitCode;
  return { names, exit, cut: first.truncated.stdout, report: await span.close() };
}

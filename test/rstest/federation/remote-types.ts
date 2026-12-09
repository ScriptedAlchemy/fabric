import { run } from "unkernel_remote/machine";

export function rejectInvalidCpuCount() {
  // @ts-expect-error The machine accepts a numeric CPU count.
  return run("uname", [], { cpus: "two" });
}

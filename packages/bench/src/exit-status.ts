import type { BenchmarkRecord } from "./types.ts";

/** 0 when every arm passed in every round, 1 when any run failed, 3 when none failed but an arm was skipped. */
export function exitStatusFor(record: BenchmarkRecord): 0 | 1 | 3 {
  if (record.runs.some(run => run.status === "failed")) return 1;
  return record.runs.some(run => run.status === "skipped") ? 3 : 0;
}

import type { BenchmarkRecord, TimingSummary } from "./types.ts";

const ms = (value: number): string => `${value.toFixed(2)} ms`;
const summary = ({ values, count, medianMs }: TimingSummary): string => {
  const [first] = values;
  if (medianMs === undefined && first !== undefined) return `${ms(first)} (1 run)`;
  return `${ms(medianMs ?? 0)} (median of ${count}: ${values.map(ms).join(", ")})`;
};

export function formatReport(record: BenchmarkRecord): string {
  const lines = [`${record.mode} benchmark, ${record.rounds} ${record.rounds === 1 ? "round" : "rounds"}`];
  for (const arm of record.arms) {
    lines.push("", arm);
    for (const run of record.runs) {
      if (run.arm !== arm) continue;
      lines.push(`  Round ${run.round}: ${run.status}${run.status === "passed" ? "" : ` — ${run.reason}`}`);
      if (run.status === "skipped") continue;
      for (const phase of run.phases) {
        const job = phase.jobs.length === 1 ? phase.jobs[0] : undefined;
        lines.push(`    ${phase.work}: wall ${ms(phase.ms)}` +
          (job?.bootMs === undefined ? "" : `, boot ${ms(job.bootMs)}`) +
          (job?.execMs === undefined ? "" : `, execution ${ms(job.execMs)}`) +
          (phase.error === undefined ? "" : ` — ${phase.error}`));
      }
    }
    for (const phase of record.summary.filter(phase => phase.arm === arm)) {
      lines.push(`  ${phase.work}: wall ${summary(phase.ms)}` +
        (phase.bootMs === undefined ? "" : `; boot ${summary(phase.bootMs)}`) +
        (phase.execMs === undefined ? "" : `; execution ${summary(phase.execMs)}`));
    }
  }
  lines.push("", "Does not show", ...record.doesNotShow.map(item => `  - ${item}`));
  lines.push(`Where it ran (${record.network})`);
  if (record.network === "local-socket") lines.push("  LOCAL-SOCKET MEASUREMENT — NOT A HARDWARE RESULT");
  for (const { name, identity, load } of record.providers) {
    lines.push(`  ${name}: ${identity.platform}/${identity.architecture}, ${identity.hardwareModel}, ${identity.cores} cores, ID ${identity.id}; load ${load.loadAverage.map(n => n.toFixed(2)).join(", ")}`);
    if (load.busiest?.length) lines.push(`    busiest other processes: ${load.busiest.join(", ")}`);
  }
  return lines.join("\n");
}

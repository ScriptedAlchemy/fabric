import { execFileSync } from "node:child_process";
import { jobRecordReader } from "../packages/cli/src/job-record.ts";

export function jobReceipt(cli, env, bytes) {
  const reader = jobRecordReader();
  const [, settled] = reader.push(bytes);
  reader.end();
  if (settled?.type !== "settled") throw new Error("Missing Fabric job settlement.");
  const output = execFileSync(process.execPath, [cli, "inspect", settled.id, "--json"], { env, maxBuffer: 16 << 20 });
  const job = JSON.parse(output);
  if (job.id !== settled.id || job.state !== settled.state || job.exitCode !== settled.exitCode || !job.receipt) {
    throw new Error("The recorded job and its receipt disagree.");
  }
  return job.receipt;
}

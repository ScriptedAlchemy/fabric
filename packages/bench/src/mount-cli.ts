import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isCount } from "./derive.ts";
import { runLocalMountBenchmark } from "./mount.ts";
import { writeRecord } from "./record.ts";
import { formatReport } from "./report.ts";

export async function runMountCommand(args: readonly string[]) {
  const { values } = parseArgs({ args, options: {
    dist: { type: "string", default: process.env.UNKERNEL_BUILD_DIR ?? "dist" },
    rounds: { type: "string", default: "3" },
    out: { type: "string" },
    json: { type: "boolean" },
  } });
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !isCount(rounds)) throw new Error("--rounds must be a positive integer");
  const directory = values.out === undefined
    ? fileURLToPath(new URL("../../../demos/cluster/results/", import.meta.url))
    : resolve(values.out);
  const record = await runLocalMountBenchmark(values.dist, rounds);
  const path = await writeRecord(record, directory);
  console.log(values.json ? JSON.stringify(record, null, 2) : formatReport(record));
  (values.json ? console.error : console.log)(`Record written to ${path}`);
  return record.runs.every(run => run.status === "passed") ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await runMountCommand(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

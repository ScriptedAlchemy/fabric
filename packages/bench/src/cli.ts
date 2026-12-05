import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isCount } from "./derive.ts";
import { formatReport, runBenchmark, writeRecord } from "./index.ts";
import { localAdapter } from "./local-adapter.ts";
import { localBenchmark } from "./local.ts";

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      rounds: { type: "string", default: "3" },
      out: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (positionals.length !== 1 || positionals[0] !== "local") {
    throw new Error("Usage: node packages/bench/src/cli.ts local [--rounds N] [--out DIR] [--json]");
  }
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !isCount(rounds)) throw new Error("--rounds must be a positive integer");
  const directory = values.out === undefined
    ? fileURLToPath(new URL("../../../demos/cluster/results/", import.meta.url))
    : resolve(values.out);
  const { adapter, nativeUnavailable } = await localAdapter();
  const record = await runBenchmark(localBenchmark(nativeUnavailable), adapter, rounds);
  const path = await writeRecord(record, directory);
  if (values.json) {
    console.log(JSON.stringify(record, null, 2));
    console.error(`Record written to ${path}`);
  } else {
    console.log(formatReport(record));
    console.log(`Record written to ${path}`);
  }
  if (record.runs.some(run => run.status === "failed")) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

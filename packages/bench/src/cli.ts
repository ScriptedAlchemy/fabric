import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { isCount } from "./derive.ts";
import { exitStatusFor, formatReport, runBenchmark, writeRecord } from "./index.ts";
import { localAdapter } from "./local-adapter.ts";
import { localBenchmark, portableBenchmark } from "./local.ts";

interface BenchLocations {
  nodeDir: URL;
  nativeAssetBase: URL;
  nativeImageDir: string;
  resultsDir: string;
}

export async function runBenchCommand(mode: "local" | "portable", args: readonly string[], locations: BenchLocations) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      rounds: { type: "string", default: "3" },
      out: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !isCount(rounds)) throw new Error("--rounds must be a positive integer");
  const directory = values.out === undefined ? locations.resultsDir : resolve(values.out);
  const { adapter, nativeUnavailable } = await localAdapter(locations);
  const benchmark = mode === "local" ? localBenchmark(nativeUnavailable) : portableBenchmark();
  const record = await runBenchmark(benchmark, adapter, rounds);
  const path = await writeRecord(record, directory);
  if (values.json) {
    console.log(JSON.stringify(record, null, 2));
    console.error(`Record written to ${path}`);
  } else {
    console.log(formatReport(record));
    console.log(`Record written to ${path}`);
  }
  return exitStatusFor(record);
}

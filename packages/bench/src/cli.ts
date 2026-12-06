import { arch } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isCount } from "./derive.ts";
import { exitStatusFor, formatReport, runBenchmark, writeRecord } from "./index.ts";
import { localAdapter } from "./local-adapter.ts";
import { localBenchmark, portableBenchmark } from "./local.ts";

/** Where the Node remote, the native image and the default results directory are. A checkout is the default. */
export interface BenchLocations {
  nodeDir: URL;
  nativeImageDir: string;
  resultsDir: string;
}

export const checkoutLocations: BenchLocations = {
  nodeDir: new URL("../../../dist/node/", import.meta.url),
  nativeImageDir: fileURLToPath(new URL(`../../../build/native-vm/${arch() === "x64" ? "x86_64" : arch()}/`, import.meta.url)),
  resultsDir: fileURLToPath(new URL("../../../demos/cluster/results/", import.meta.url)),
};

export async function runBenchCommand(mode: "local" | "portable", args: readonly string[], locations = checkoutLocations) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== "local" && mode !== "portable") {
    console.error("Usage: node packages/bench/src/cli.ts local|portable [--rounds N] [--out DIR] [--json]");
    process.exitCode = 1;
  } else {
    runBenchCommand(mode, args).then(code => {
      process.exitCode = code;
    }, error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
}

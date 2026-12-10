import type { FleetBackend } from "@fabric/bench/fleet";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { startLoopbackFleet } from "./loopback-fleet.ts";
import { enrolledPool } from "./enrollment.ts";
import { resultsDir } from "./build-dir.ts";
import { UsageError } from "./usage.ts";

export async function fleetBenchCommand(args: string[], signal: AbortSignal) {
  const { exitStatusFor, writeRecord } = await import(/* webpackIgnore: true */ "@fabric/bench");
  const { fleetBackends, formatFleetReport, runFleetBenchmark } = await import(/* webpackIgnore: true */ "@fabric/bench/fleet");
  const { values } = parseArgs({ args, options: {
    rounds: { type: "string", default: "3" }, out: { type: "string" }, json: { type: "boolean" },
    "local-providers": { type: "string" }, backend: { type: "string", default: "wasm" },
  } });
  const backend = values.backend as FleetBackend;
  if (!fleetBackends.includes(backend)) throw new UsageError(`--backend must be one of ${fleetBackends.join(", ")}`);
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) throw new UsageError("--rounds must be a positive integer");
  const countText = values["local-providers"];
  const count = Number(countText);
  if (countText !== undefined && (!/^\d+$/.test(countText) || count < 2 || count > 24)) {
    throw new UsageError("--local-providers must be an integer from 2 to 24 for the 24-job queue");
  }
  const directory = values.out === undefined
    ? resultsDir : resolve(values.out);
  await using fixture = countText === undefined ? undefined : await startLoopbackFleet(signal);
  if (fixture) {
    for (let index = 2; index <= count; index++) await fixture.join(`fleet-${index}`);
  }
  const pool = await enrolledPool(fixture?.home);
  const method = `fabric bench fleet${fixture ? ` --local-providers ${count}` : ""}${backend === "wasm" ? "" : ` --backend ${backend}`} --rounds ${rounds}`;
  const record = await runFleetBenchmark(pool, rounds, method, signal, backend);
  const path = await writeRecord(record, directory);
  if (values.json) {
    console.log(JSON.stringify(record, null, 2));
    console.error(`Record written to ${path}`);
  } else {
    console.log(formatFleetReport(record));
    console.log(`Record written to ${path}`);
  }
  return exitStatusFor(record);
}

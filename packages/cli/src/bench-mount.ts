import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { exitStatusFor, writeRecord } from "@fabric/bench";
import { formatAcrossMountReport, runAcrossMountBenchmark } from "@fabric/bench/across";
import { enrolledPool } from "./membership.ts";
import { startLoopbackFleet } from "./loopback-fleet.ts";
import { UsageError } from "./usage.ts";

const bin = fileURLToPath(new URL("./main.ts", import.meta.url));

export async function mountAcrossCommand(args: string[], signal: AbortSignal) {
  const { values } = parseArgs({ args, options: {
    across: { type: "boolean" }, rounds: { type: "string", default: "3" }, out: { type: "string" }, json: { type: "boolean" },
    "local-providers": { type: "string" },
  } });
  if (!values.across) throw new UsageError("Usage: fabric bench mount --across [--local-providers 2] [--rounds N] [--out DIR] [--json]");
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) throw new UsageError("--rounds must be a positive integer");
  if (values["local-providers"] !== undefined && values["local-providers"] !== "2") {
    throw new UsageError("--local-providers must be 2 for the across mount benchmark.");
  }
  const directory = values.out === undefined
    ? fileURLToPath(new URL("../../../demos/cluster/results/", import.meta.url)) : resolve(values.out);
  await using fixture = values["local-providers"] === undefined ? undefined : await startLoopbackFleet(signal);
  if (fixture) await fixture.join("fleet-2");
  const home = fixture?.home;
  const root = await mkdtemp(join(tmpdir(), "fabric-mount-across-"));
  const env = { ...process.env, ...(home && { FABRIC_HOME: home }) };
  const child = spawn(process.execPath, [bin, "share", root, "--as", "mount-bench", "--allow-all-members", "--mode", "rw", "--ttl", "30m"], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let published = "";
  const exporter = new Promise<string>((resolveId, reject) => {
    const timer = setTimeout(() => reject(new UsageError(`fabric share did not publish. ${published}`)), 20_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      published += chunk;
      const id = /from (SHA256:[a-f0-9]{64})/.exec(published)?.[1];
      if (id) {
        clearTimeout(timer);
        resolveId(id);
      }
    });
    child.once("exit", code => reject(new UsageError(`fabric share exited ${code} before publishing. ${published}`)));
  });
  const stopShare = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); };
  try {
    const exporterId = await exporter;
    const pool = await enrolledPool(home);
    const method = `fabric bench mount --across${fixture ? " --local-providers 2" : ""} --rounds ${rounds}`;
    const record = await runAcrossMountBenchmark(pool, root, exporterId, rounds, method, signal);
    const path = await writeRecord(record, directory);
    if (values.json) {
      console.log(JSON.stringify(record, null, 2));
      console.error(`Record written to ${path}`);
    } else {
      console.log(formatAcrossMountReport(record));
      console.log(`Record written to ${path}`);
    }
    return exitStatusFor(record);
  } finally {
    stopShare();
    await rm(root, { recursive: true, force: true });
  }
}

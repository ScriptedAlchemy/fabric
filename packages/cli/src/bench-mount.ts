import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { enrolledPool } from "./enrollment.ts";
import { startLoopbackFleet } from "./loopback-fleet.ts";
import { mainModule, resultsDir } from "./build-dir.ts";
import { stagingDirectory } from "./staging.ts";
import { UsageError } from "./usage.ts";

/** Without --across, the exporter and the other provider are two loopback providers on this machine. */
export async function mountBenchCommand(args: string[], signal: AbortSignal) {
  const { exitStatusFor, writeRecord } = await import(/* webpackIgnore: true */ "@fabric/bench");
  const { formatAcrossMountReport, runAcrossMountBenchmark } = await import(/* webpackIgnore: true */ "@fabric/bench/across");
  const { values } = parseArgs({ args, options: {
    across: { type: "boolean" }, rounds: { type: "string", default: "3" }, out: { type: "string" }, json: { type: "boolean" },
  } });
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) throw new UsageError("--rounds must be a positive integer");
  const directory = values.out === undefined
    ? resultsDir : resolve(values.out);
  await using fixture = values.across ? undefined : await startLoopbackFleet(signal);
  if (fixture) await fixture.join("fleet-2");
  const home = fixture?.home ?? fabricHome();
  const root = await mkdtemp(join(await stagingDirectory(home, "mount-bench"), "root-"));
  const env = { ...process.env, ...(fixture && { FABRIC_HOME: fixture.home }) };
  const child = spawn(process.execPath, [mainModule, "share", root, "--as", "mount-bench", "--allow-all-members", "--mode", "rw", "--ttl", "30m"], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let published = "", stderr = "";
  const exporter = Promise.withResolvers<string>();
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    published = (published + chunk).slice(-8192);
    const id = /from (SHA256:[a-f0-9]{64})/.exec(published)?.[1];
    if (id) exporter.resolve(id);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  child.once("error", error => exporter.reject(error));
  const closed = new Promise<void>(done => child.once("close", (code, reason) => {
    exporter.reject(new UsageError(`fabric share exited ${reason ?? code} before publishing. ${published}${stderr}`));
    done();
  }));
  const deadline = setTimeout(() => exporter.reject(new UsageError(`fabric share did not publish. ${published}${stderr}`)), 20_000);
  const abort = () => exporter.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const exporterId = await exporter.promise.finally(() => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
    });
    const pool = await enrolledPool(home);
    const method = `fabric bench mount${fixture ? "" : " --across"} --rounds ${rounds}`;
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
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const escalation = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await closed; }
    finally {
      clearTimeout(escalation);
      await rm(root, { recursive: true, force: true });
    }
  }
}

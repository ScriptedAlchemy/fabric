import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseWorkspaceName } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { checkoutRoot as root } from "./build-dir.ts";
import { localMembership } from "./local-membership.ts";
import { enrolledWorkspaces } from "./shell.ts";
import { stagingDirectory } from "./staging.ts";
import { UsageError, workspaceBenchUsage } from "./usage.ts";


const script = "packages/bench/src/workspace-build.ts";
export async function workspaceBenchmarkCommand(args: string[]) {
  const { exitStatusFor, formatReport, writeRecord } = await import(/* webpackIgnore: true */ "@fabric/bench");
  const { runWorkspaceBenchmark } = await import(/* webpackIgnore: true */ "@fabric/bench/workspace");
  const { values } = parseArgs({ args, options: {
    workspace: { type: "string", multiple: true },
    "local-providers": { type: "string" },
    rounds: { type: "string", default: "3" },
    out: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) { console.log(workspaceBenchUsage); return 0; }
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) {
    throw new UsageError("--rounds must be a positive integer");
  }
  const local = values["local-providers"];
  const names = values.workspace ?? [];
  if (local !== undefined && names.length) throw new UsageError("Choose either --workspace or --local-providers");
  const count = local === undefined ? names.length : Number(local);
  if ((local !== undefined && !/^\d+$/.test(local)) || !Number.isSafeInteger(count) || count < 2 || count > 24) {
    throw new UsageError("Use 2 to 24 --workspace entries or --local-providers 2 to 24");
  }
  for (const name of names) {
    const parsed = parseWorkspaceName(name);
    if (!parsed.ok) throw new UsageError(parsed.error.message);
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort(130);
  const terminate = () => stop.abort(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  let directory: string | undefined;
  let membership: ReturnType<typeof localMembership> | undefined;
  try {
    const mounts = names.map(name => ({ cwd: `/workspace/${name}`, script }));
    let home: string | undefined;
    if (local !== undefined) {
      directory = await mkdtemp(join(await stagingDirectory(fabricHome(), "workspace-bench"), "local-"));
      membership = localMembership(directory);
      home = membership.home("local-1");
      let seed: Awaited<ReturnType<typeof membership.up>> | undefined;
      for (let i = 1; i <= count; i++) {
        stop.signal.throwIfAborted();
        const name = `local-${i}`;
        const source = join(directory, name, "packages", "contract");
        await mkdir(source, { recursive: true });
        await cp(join(root, "packages/contract/src"), join(source, "src"), { recursive: true });
        await cp(join(root, "packages/contract/package.json"), join(source, "package.json"));
        const claims = { [name]: join(directory, name) };
        if (seed) {
          await membership.join("local-1", name, claims);
          await membership.call(name, "approve", seed, "--workspace-commands");
        } else seed = await membership.up(name, claims);
        mounts.push({ cwd: `/workspace/${name}`, script: join(root, script) });
      }
    }
    stop.signal.throwIfAborted();
    const { session } = await enrolledWorkspaces(home);
    const record = await runWorkspaceBenchmark(session, mounts, rounds, stop.signal);
    const path = await writeRecord(record, values.out === undefined ? join(root, "demos/cluster/results") : resolve(values.out));
    console.log(values.json ? JSON.stringify(record, null, 2) : formatReport(record));
    (values.json ? console.error : console.log)(`Record written to ${path}`);
    return stop.signal.aborted ? stop.signal.reason : exitStatusFor(record);
  } catch (error) {
    if (stop.signal.aborted) return stop.signal.reason;
    throw error;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    try { await membership?.close(); }
    finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }
}

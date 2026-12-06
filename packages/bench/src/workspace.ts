import type { discoveredWorkspace } from "@fabric/client/discovered-workspace";
import { runBenchmark } from "./runner.ts";
import { isProvider, isToolchain } from "./record.ts";
export { exitStatusFor, formatReport, writeRecord } from "./index.ts";
import type { Benchmark, Fabric, Job, JobResult, NonEmpty, Provider, Toolchain } from "./types.ts";

type Session = ReturnType<typeof discoveredWorkspace>;
type Destination = { cwd: string; script: string };
type Arm = "one" | "all";

const backend = "process";
const jobsPerPhase = 24;
const stagePattern = /^\.fabric-workspace-bench-[a-zA-Z0-9]{6}$/;

export async function runWorkspaceBenchmark(
  session: Session, destinations: readonly Destination[], rounds: number, signal: AbortSignal,
) {
  if (destinations.length < 2 || destinations.length > jobsPerPhase) {
    throw new Error("The workspace benchmark needs 2 to 24 workspace owners");
  }
  const targets = destinations.map(destination => ({ ...destination, ...session.owner(destination.cwd) }));
  if (new Set(targets.map(({ target }) => target.id)).size !== targets.length ||
      new Set(targets.map(({ name }) => name)).size !== targets.length) {
    throw new Error("Choose one workspace per provider, with distinct provider names");
  }
  type Target = (typeof targets)[number];
  const byName = new Map(targets.map(target => [target.name, target]));
  const pending = new Map<string, Promise<JobResult>>();
  const toolchains = new Map<string, Toolchain>();

  async function invoke(destination: Target, args: readonly string[], commandSignal?: AbortSignal, observe?: Parameters<Fabric["runJob"]>[1]) {
    if (session.owner(destination.cwd).target.id !== destination.target.id) {
      throw new Error(`Workspace ownership changed for ${destination.cwd}`);
    }
    const streams = { stdout: new Array<Buffer>(), stderr: new Array<Buffer>() };
    const outcome = await session.run(destination.cwd, "node", [destination.script, ...args], {
      timeoutMs: 120_000, ...(commandSignal && { signal: commandSignal }),
      onEvent(event) {
        if (event.type === "accepted") observe?.("exec");
        if (event.type === "stopped") observe?.("stop");
        if (event.type === "output") streams[event.stream].push(Buffer.from(event.chunk.base64, "base64"));
      },
    });
    if (outcome.status !== "done" && outcome.status !== "killed") {
      throw new Error(typeof outcome.reason === "string" ? outcome.reason : outcome.reason.kind);
    }
    return {
      backend: outcome.receipt.backend.kind,
      exitCode: outcome.status === "done" ? outcome.exitCode : null,
      stdout: Buffer.concat(streams.stdout).toString(),
      stderr: Buffer.concat(streams.stderr).toString(),
    };
  }

  async function checked(target: Target, args: string[], commandSignal?: AbortSignal) {
    const result = await invoke(target, args, commandSignal);
    if (result.exitCode !== 0) {
      throw new Error(`${target.name} ${args[0]} exited with ${result.exitCode}. ${result.stderr.trim().slice(-2000)}`);
    }
    return result.stdout.trim();
  }

  const adapter: Fabric = {
    async listProviders() {
      const measured = await Promise.all(targets.map(async target => {
        const probe: unknown = JSON.parse(await checked(target, ["host"], signal));
        if (!isProvider(probe)) throw new Error(`${target.name} returned invalid host details`);
        if (!("toolchain" in probe) || !isToolchain(probe.toolchain)) throw new Error(`${target.name} returned invalid Node or tsc versions`);
        toolchains.set(target.name, probe.toolchain);
        const { toolchain: _, ...provider } = probe;
        return { ...provider, name: target.name };
      }));
      const [first, ...rest] = measured;
      if (!first) throw new Error("No workspace owners");
      return [first, ...rest];
    },
    async runJob(job, observe) {
      const target = byName.get(job.provider);
      const toolchain = toolchains.get(job.provider);
      if (!target || !toolchain) throw new Error(`Unknown workspace provider ${job.provider}`);
      const previous = pending.get(job.provider);
      const task = (async () => {
        await previous?.catch(() => {});
        signal.throwIfAborted();
        const result = await invoke(target, job.args ?? [], signal, observe);
        return result.backend === backend ? { ...result, toolchain } : result;
      })();
      pending.set(job.provider, task);
      try { return await task; }
      finally { if (pending.get(job.provider) === task) pending.delete(job.provider); }
    },
  };

  const benchmark: Benchmark<Arm, NonEmpty<Provider>> = {
    mode: "workspace",
    scope: "Native TypeScript processes, 24 jobs, authenticated HTTPS, one workspace per provider.",
    method: [
      `Workspaces in selection order (first is the one arm): ${targets.map(({ cwd, name }) => `${cwd} on ${name}`).join(", ")}.`,
      "The queue cycles eight times through Fabric contract, membership wire, and membership TLS builds. Jobs use the installed compiler and local dependencies.",
      "One runs the same queue on the first workspace owner. All assigns jobs round-robin to the selected owners. Each owner runs one process at a time.",
      "Cold compiles with fresh job directories. Warm edits a generated entry, reuses the TypeScript build state, and verifies changed output.",
      "Each job hashes emitted JavaScript and declarations. The harness compares the ordered digests for each phase across arms and rounds.",
      "Wall time covers the full queue, TLS admission, compilation and proof hashing. Host probes capture Node and tsc versions before timing. Directory preparation and cleanup are outside the timed phases.",
    ],
    doesNotShow: [
      "Cold host filesystem caches, hardware scaling from loopback runs, or performance of the Rspack, T3 and TraceDecay workloads.",
      "Synchronized worktrees, shared filesystems, or persistent shell state.",
    ],
    arms: ["one", "all"],
    async prepare(_adapter, providers) { return providers; },
    async run(arm, providers, measure) {
      signal.throwIfAborted();
      const active = arm === "one" ? [providers[0]] : providers;
      const stages = new Map<string, string>();
      try {
        for (const { name } of active) {
          const target = byName.get(name);
          if (!target) throw new Error(`Unknown workspace provider ${name}`);
          signal.throwIfAborted();
          const stage = await checked(target, ["prepare"]);
          if (!stagePattern.test(stage)) throw new Error(`${name} returned an invalid build directory`);
          stages.set(name, stage);
        }
        for (const phase of ["cold", "warm"]) {
          const jobs = Array.from({ length: jobsPerPhase }, (_, index): Job => {
            const provider = active[index % active.length]?.name;
            const stage = provider && stages.get(provider);
            if (!provider || !stage) throw new Error("Workspace build directory is unavailable");
            return { provider, backend, command: "node", args: [phase, stage, String(index)] };
          });
          const [first, ...rest] = jobs;
          if (!first) throw new Error("No workspace build jobs");
          await measure({ work: phase, job: [first, ...rest] });
        }
      } finally {
        const cleaned = await Promise.allSettled(targets.flatMap(target => {
          const stage = stages.get(target.name);
          return stage ? [checked(target, ["clean", stage])] : [];
        }));
        const errors = cleaned.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []);
        if (errors.length) throw new Error(`Workspace build cleanup failed. ${errors.join(". ")}`);
      }
    },
  };
  return runBenchmark(benchmark, adapter, rounds);
}

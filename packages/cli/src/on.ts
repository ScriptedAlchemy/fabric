import { writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { parseWorkspaceName } from "@fabric/contract";
import { history } from "./jobs.ts";
import { writeOutput } from "./output.ts";
import { matchesRequirements, requirements } from "./requirements.ts";
import { run } from "./run.ts";
import { enrolledWorkspaces } from "./shell.ts";
import { duration, recordDescriptor, reportDescriptor, UsageError } from "./usage.ts";

const cudaProbe = `import ctypes as c
cuda = c.CDLL("libcuda.so.1")
count = c.c_int()
if cuda.cuInit(0) or cuda.cuDeviceGetCount(c.byref(count)) or count.value < 1:
    raise SystemExit("CUDA driver found no usable device")
`;
const docker = 'exec docker run --init --rm --pull=never --network=none --cap-drop=ALL --security-opt=no-new-privileges --device=nvidia.com/gpu=0 --user "$(id -u):$(id -g)"';

// PWD belongs to the remote workspace. Keep user-supplied image, executable and arguments out of the shell source.
const container = `case "$PWD" in *','*|*'"'*) echo 'Unsupported Docker bind path' >&2; exit 2;; esac
image=$1
program=$2
shift 2
${docker} --mount "type=bind,src=$PWD,dst=/workspace" -w /workspace --entrypoint "$program" "$image" "$@"`;

async function workspaceCommand(terms: string[], flags: string[], argv: string[], signal: AbortSignal) {
  const { values } = parseArgs({ args: flags, options: {
    "report-fd": { type: "string" }, "record-fd": { type: "string" }, workspace: { type: "string", multiple: true }, image: { type: "string" }, cpus: { type: "string" },
    timeout: { type: "string" }, "dry-run": { type: "boolean" }, json: { type: "boolean" },
  } });
  const report = reportDescriptor(values["report-fd"]);
  const recordFd = recordDescriptor(values["record-fd"], report);
  const names = values.workspace;
  if (!names?.length || !names.every(name => parseWorkspaceName(name).ok)) throw new UsageError("Give a registered --workspace NAME.");
  const needs = requirements(terms, true);
  const { image } = values;
  if (image !== undefined && (!needs.cuda || !image || /^-|[\s\0]/.test(image))) throw new UsageError("Use a provider-local --image NAME with cuda.");
  const cpus = Number(values.cpus ?? 1);
  if (!Number.isSafeInteger(cpus) || cpus < 1) throw new UsageError("--cpus must be a positive integer.");
  const timeoutMs = values.timeout === undefined ? undefined : duration("timeout", values.timeout);
  const program = basename(argv[0]!);
  const reason = `Requires ${needs.terms.join(", ")} in an approved host workspace` +
    (image ? `. Docker image ${image} sees device 0 and the workspace read-write, with networking disabled.` : ". Runs with the provider user's permissions.");
  if (values["dry-run"]) {
    const plan = { program, mode: "workspace", workspaces: names, reason, cpus, timeoutMs, image };
    console.log(values.json ? JSON.stringify(plan) : `${program} · workspace ${names.join(", ")}\n${reason}\nPlan only. No probe or command started.`);
    return 0;
  }
  if (values.json) throw new UsageError("Use --json with --dry-run.");
  const workload = createHash("sha256").update(JSON.stringify([names, needs.terms, image, argv])).digest("hex");
  using store = await history();
  return await store.track({ mode: "workspace", workload, program, placement: names.join(", "), reason, requested: { cpus } }, signal, async job => {
    writeSync(report ?? 2, `fabric: job ${job.id} · ${reason}\n`);
    const { registry, session } = await enrolledWorkspaces();
    const owners = registry.owners();
    const providers = registry.list();
    const candidates = [...new Set(names)].flatMap(name => {
      const path = "/workspace/" + name;
      if (names.length > 1 && !owners.get(name)?.ok) return [];
      const { target } = session.owner(path);
      const view = providers.find(item => item.state === "ready" && item.capabilities.id === target.id);
      if (view?.state !== "ready" || !matchesRequirements(needs, view.capabilities) ||
          !view.capabilities.backends.some(b => b.kind === "process") || !view.offer.freeSlots || view.offer.freeCores < cpus) return [];
      return [{ path, view }];
    }).sort((a, b) => (a.view.offer.hostCpuPercent ?? 100) - (b.view.offer.hostCpuPercent ?? 100) ||
      b.view.offer.freeCores - a.view.offer.freeCores);
    if (!candidates.length) throw new UsageError(`No available workspace matches ${needs.terms.join(", ")}. Check fabric status.`);
    const failures: string[] = [];
    for (const { path, view } of candidates) {
      const { name } = view.capabilities;
      if (needs.cuda) {
        const python = ["-I", "-S", "-c", cudaProbe];
        const probe = await session.run(path, image ? "/bin/sh" : "python3", image
          ? ["-ec", `${docker} --read-only --entrypoint python3 "$@"`, "fabric", image, ...python] : python, { signal: job.signal, timeoutMs: 15_000 });
        if (probe.status !== "done" || probe.exitCode !== 0) {
          failures.push(`${name}: CUDA probe ${probe.status === "done" ? probe.stderr.trim().slice(-320) || "failed" : probe.status}`);
          continue;
        }
      }
      job.update({ placement: name });
      const result = await session.run(path, image ? "/bin/sh" : argv[0]!, image ? ["-ec", container, "fabric", image, ...argv] : argv.slice(1), {
        signal: job.signal, cpus, ...(timeoutMs !== undefined && { timeoutMs }),
        onEvent(event) {
          if (event.type === "accepted") job.update({ state: "running", providers: [view.capabilities.id] });
          if (event.type !== "output") return;
          job.output(event.data);
          return writeOutput(process[event.stream], event.data, job.signal);
        },
      });
      if (result.status === "done" || result.status === "killed") {
        job.update({ receipt: result.receipt });
        if (result.status === "done") {
          job.exited(result.exitCode);
          return result.exitCode;
        }
      }
      const problem = result.status === "killed" ? result.signal : typeof result.reason === "string" ? result.reason : result.reason.kind;
      job.update({ state: result.status, problem });
      console.error(`fabric: ${name} ${result.status} · ${problem}`);
      return 1;
    }
    throw new Error(`No usable CUDA device. ${failures.join("; ")}. Check Python 3, the driver and any requested local image.`);
  }, recordFd);
}

export async function onCommand(args: string[], signal: AbortSignal) {
  const at = args.indexOf("--");
  if (at < 1 || !args[at + 1]) throw new UsageError("Use fabric on REQUIREMENT ... [OPTIONS] -- COMMAND [ARG ...]. See fabric help on.");
  const firstFlag = args.findIndex(arg => arg.startsWith("-"));
  const terms = args.slice(0, firstFlag);
  const flags = args.slice(firstFlag, at);
  const argv = args.slice(at + 1);
  if (flags.some(arg => arg === "--workspace" || arg.startsWith("--workspace="))) return workspaceCommand(terms, flags, argv, signal);
  const selection = terms.length === 1 && terms[0] === "auto" ? ["--preset", "fleet"] : ["--requires", terms.join(",")];
  return run({ flags: [...selection, ...flags], command: argv }, signal, () => {});
}

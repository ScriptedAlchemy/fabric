import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { guestArchitecture } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { fabricHome } from "@fabric/provider/provider-identity";
import { discoverMembership } from "./enrollment.ts";
import { active, interruptedSession } from "./environment-session.ts";
import { catalogLock, entryPath, lock, present, readRecord, workspaceDirectory, workspaceEnv } from "./environment-store.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import { runFleet } from "./fleet.ts";
import { history } from "./jobs.ts";
import { requirements } from "./requirements.ts";
import type { Command } from "./local.ts";
import { compare, parseExpectation, preflight, sourceIdentity, verificationReport } from "./check-inputs.ts";
import type { SourceIdentity } from "./check-inputs.ts";
import { freezeWorkspace, parseOutputs, publishOutputs } from "./frozen-check.ts";
import { writeOutput } from "./output.ts";
import { runReporter } from "./run.ts";
import { withdrawExport } from "./share.ts";
import { duration, environmentUsage, guestAdmissionMs, reportDescriptor, UsageError } from "./usage.ts";

// The guest runs this before the command. A check passes each root's HEAD and base as the host read them, so the guest
// refuses a workspace that moved between the host's read and its own. An empty expectation skips that comparison.
const verify = `command -v git >/dev/null || { echo 'fabric: use an image with Git for this workspace' >&2; exit 2; }
base=$1
roots=$2
shift 2
while [ "$roots" -gt 0 ]; do
  root=$1 want=$2 wantbase=$3
  shift 3
  roots=$((roots - 1))
  test ! -L "$root" && test -d "$root/.git" && test ! -L "$root/.git" || { echo "fabric: missing Git directory in $root" >&2; exit 2; }
  if ! head=$(git -C "$root" rev-parse --verify --quiet 'HEAD^{commit}'); then
    branch=$(git -C "$root" symbolic-ref -q HEAD) || exit 2
    if [ -n "$base" ] || git -C "$root" show-ref --verify --quiet "$branch"; then
      echo "fabric: cannot resolve HEAD in $root" >&2
      exit 2
    fi
    head="unborn $branch"
  fi
  [ -z "$want" ] || test "$head" = "$want" || { echo "fabric: $root HEAD is $head, expected $want" >&2; exit 2; }
  echo "fabric: $root HEAD $head" >&2
  if [ -n "$base" ]; then
    ref=$(git -C "$root" rev-parse --verify --end-of-options "$base^{commit}") || exit 2
    [ -z "$wantbase" ] || test "$ref" = "$wantbase" || { echo "fabric: $root $base is $ref, expected $wantbase" >&2; exit 2; }
    git -C "$root" merge-base "$head" "$ref" >/dev/null || { echo "fabric: no common base with $base in $root" >&2; exit 2; }
    echo "fabric: $root $base $ref" >&2
  fi
done
exec "$@"`;

function checkRoots(record: EnvironmentRecord, base?: string) {
  const git = record.source?.kind === "git" ? record.source : undefined;
  return git || base ? git?.roots ?? ["."] : [];
}

export function workspaceCommand(record: EnvironmentRecord, command: Command, base?: string, identity?: SourceIdentity): Command {
  const git = record.source?.kind === "git" ? record.source : undefined;
  const roots = identity?.roots ?? checkRoots(record, base).map(root => ({ root, head: "", base: "" }));
  if (!roots.length) return command;
  const expected = roots.flatMap(root => [root.root, root.head, root.base ?? ""]);
  return ["/bin/sh", "-ec", verify, "fabric", base ?? git?.base ?? "", String(roots.length), ...expected, ...command];
}

async function openCheck(directory: string, path: string, signal: AbortSignal) {
  using catalog = await catalogLock(directory, signal);
  const record = await readRecord(path);
  if (!active(path) && await interruptedSession(path, record)) {
    throw new Error(`Run fabric env stop ${record.name} to withdraw its earlier workspace export.`);
  }
  const project = await workspaceDirectory(path);
  const lease = lock(join(path, "checks.sqlite"), 0, "read");
  if (!lease) throw new Error(`Cannot open ${record.name} for reading.`);
  return { record, project, lease };
}

export function parseCheck(args: string[]) {
  const at = args.indexOf("--");
  const name = args[0], program = args[at + 1];
  if (!name || at < 1 || !program) throw new UsageError(environmentUsage);
  const { values } = parseArgs({ args: args.slice(1, at), options: {
    "report-fd": { type: "string" }, on: { type: "string" }, base: { type: "string" }, deadline: { type: "string" },
    expect: { type: "string", multiple: true }, requires: { type: "string" },
    frozen: { type: "boolean" }, output: { type: "string", multiple: true },
  } });
  if (values.output && !values.frozen) throw new UsageError("--output needs --frozen.");
  if (values.on === "" || values.base === "" || values.base?.startsWith("-")) throw new UsageError(environmentUsage);
  if (values.on !== undefined && values.requires !== undefined) throw new UsageError("Use --on or --requires, not both.");
  const needs = values.requires === undefined ? undefined : requirements([values.requires]);
  if (needs?.backend === "wasm") throw new UsageError("Private checks need a native VM. Remove wasm from --requires.");
  const expect = (values.expect ?? []).map(parseExpectation);
  const deadline = values.deadline === undefined ? undefined : duration("deadline", values.deadline);
  const outputs = parseOutputs(values.output ?? []);
  return { name, values, needs, expect, outputs, frozen: values.frozen === true, deadline, reportFd: reportDescriptor(values["report-fd"]) ?? 2, program, argv: args.slice(at + 2) };
}

async function withdrawalConfirmed(home: string, name: string, publicationId: string) {
  try {
    await withdrawExport(home, name, publicationId);
    return true;
  } catch (error) {
    return ["ENOENT", "ECONNREFUSED"].includes(String(field(field(error, "cause"), "code")));
  }
}

export async function checkEnvironment(directory: string, args: string[], signal: AbortSignal) {
  const { name, values, needs: requested, expect, outputs, frozen, deadline, reportFd, program, argv } = parseCheck(args);
  const { record, project, lease } = await openCheck(directory, entryPath(directory, name), signal);
  using held = lease;
  // --requires dispatches one guest by requirement alone, outside the environment's provider, placement and Span.
  const target = requested ? undefined : values.on ?? record.provider ?? (record.placement ? undefined : (await discoverMembership()).self.id);
  const members = target || requested ? undefined : record.members;
  const needs = requested ?? (record.requires && requirements(record.requires));
  if (needs?.backend === "wasm") throw new UsageError("Private checks need a native VM. This environment requires Wasm.");
  const base = values.base ?? (record.source?.kind === "git" ? record.source.base : undefined);
  const roots = checkRoots(record, values.base);
  const sample = () => sourceIdentity(project, roots, base, expect)
    .catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
  const before = frozen ? undefined : await sample();
  const network = requested ? "isolated" : record.network ?? "isolated";
  const size = { ...(record.cpus && { cpus: record.cpus }), ...(record.memoryMiB && { memoryMiB: record.memoryMiB }) };
  const deadlineMs = deadline ?? guestAdmissionMs(!!record.image);
  using store = await history();
  const reports = runReporter(reportFd);
  return await reports.finish(store, signal, store.track({
    mode: "fleet", program: basename(program), placement: target ?? members?.join(", ") ?? "fleet",
    workload: createHash("sha256").update(JSON.stringify([record.id, program, argv, base, expect, before, ...frozen ? [outputs] : []])).digest("hex"), network, requested: size,
    reason: frozen ? `Check ${name} in a native guest on a private copy of the workspace taken before it starts.`
      : `Check ${name} in a native guest. Reads see the workspace and writes stay on the guest's work disk.`,
  }, signal, async job => {
    reports.started(job);
    const { report } = reports;
    report(`fabric: job ${job.id} · checking ${name} · ${frozen ? "frozen copy" : "private writes, live reads"}`);
    const write = (stream: NodeJS.WriteStream) => (bytes: Uint8Array) => {
      job.output(bytes);
      if (stream === process.stderr) reports.stderr(bytes);
      return writeOutput(stream, bytes, job.signal);
    };
    // A root image runs on one instruction set: the required one, the pinned provider's, or ARM64 among several.
    const architecture = record.image && (needs?.architecture ?? (target ? undefined : guestArchitecture("arm64")));
    const io = { signal: job.signal, stdout: write(process.stdout), stderr: write(process.stderr), report, ...(reports.receipt && { receipt: reports.receipt }) };
    const placement = { mounts: [], deadlineMs, target, distributed: false,
      ...(members && { members }), stdin: false, job };
    if (before === undefined) {
      const home = fabricHome();
      const gitRoots = record.source?.kind === "git" ? record.source.roots
        : (await present(join(project, ".git")))?.isDirectory() ? ["."] : [];
      let stage;
      try { stage = await freezeWorkspace(home, project, { roots: gitRoots, base, expect, outputs }, job.signal); }
      catch (error) {
        if (job.signal.aborted || !(error instanceof Error)) throw error;
        const verification = { status: "incomplete" as const, problems: [error.message] };
        job.update({ verification });
        const message = verificationReport(name, verification);
        throw error instanceof UsageError ? new UsageError(message) : new Error(message, { cause: error });
      }
      const { input, identity } = stage;
      const publicationId = randomUUID();
      let discard = true;
      try {
        const refused = preflight(identity);
        if (refused) {
          job.update({ verification: { ...refused, frozen: input } });
          throw new Error(verificationReport(name, refused));
        }
        report(`fabric: froze ${input.files} files, ${input.bytes} bytes, sha256 ${input.digest}`);
        const native = needs?.backend ? needs : requirements([...needs?.terms ?? [], "native"]);
        const command = workspaceCommand(record, [program, ...argv], values.base, identity);
        let status;
        try {
          status = await runFleet({ command, cwd: "/workspace", size, network, env: workspaceEnv(record) },
            record.image, architecture || undefined, io, { ...placement, project: stage.workspace, publicationId, needs: native });
        } catch (error) {
          discard = await withdrawalConfirmed(home, "project-" + job.id, publicationId);
          if (!discard) report(`fabric: kept ${stage.workspace} because its export could not be confirmed withdrawn.`);
          throw error;
        }
        const published = status === 0 && outputs.length ? await publishOutputs(home, job.id, stage, outputs, job.signal) : undefined;
        const verification = published?.problems.length
          ? { status: "incomplete" as const, before: identity, problems: published.problems, frozen: input }
          : { status: "verified" as const, before: identity, problems: [], frozen: input, ...published?.artifacts && { artifacts: published.artifacts } };
        job.update({ verification });
        if (verification.status !== "verified") throw new Error(verificationReport(name, verification));
        if (published?.artifacts) report(`fabric: published ${outputs.length} outputs to ${published.artifacts.directory}`);
        return status;
      } finally { if (discard) await stage.discard(); }
    }
    if (before instanceof Error) {
      const verification = { status: "incomplete" as const, problems: [before.message] };
      job.update({ verification });
      throw new UsageError(verificationReport(name, verification));
    }
    const refused = preflight(before);
    if (refused) {
      job.update({ verification: refused });
      throw new Error(verificationReport(name, refused));
    }
    const command = workspaceCommand(record, [program, ...argv], values.base, before);
    const status = await runFleet({ command, cwd: "/workspace", size, network, env: workspaceEnv(record) }, record.image, architecture || undefined,
      io, { ...placement, project, workspaceOverlay: true, ...(needs && { needs }) });
    if (!roots.length && !expect.length) return status;
    const verification = compare(before, await sample());
    job.update({ verification });
    if (verification.status !== "verified") throw new Error(verificationReport(name, verification));
    return status;
  }));
}

import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { guestArchitecture } from "@fabric/contract";
import { discoverMembership } from "./enrollment.ts";
import { active, interruptedSession } from "./environment-session.ts";
import { catalogLock, entryPath, lock, readRecord, workspaceDirectory, workspaceGitEnv } from "./environment-store.ts";
import type { EnvironmentRecord } from "./environment-store.ts";
import { runFleet } from "./fleet.ts";
import { history } from "./jobs.ts";
import { requirements } from "./requirements.ts";
import type { Command } from "./local.ts";
import { compare, parseExpectation, preflight, sourceIdentity, verificationReport } from "./check-inputs.ts";
import type { SourceIdentity } from "./check-inputs.ts";
import { writeOutput } from "./output.ts";
import { duration, environmentUsage, reportDescriptor, UsageError } from "./usage.ts";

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
  } });
  if (values.on === "" || values.base === "" || values.base?.startsWith("-")) throw new UsageError(environmentUsage);
  if (values.on !== undefined && values.requires !== undefined) throw new UsageError("Use --on or --requires, not both.");
  const needs = values.requires === undefined ? undefined : requirements([values.requires]);
  if (needs?.backend === "wasm") throw new UsageError("Private checks need a native VM. Remove wasm from --requires.");
  const expect = (values.expect ?? []).map(parseExpectation);
  const deadline = values.deadline === undefined ? undefined : duration("deadline", values.deadline);
  return { name, values, needs, expect, deadline, reportFd: reportDescriptor(values["report-fd"]) ?? 2, program, argv: args.slice(at + 2) };
}

export async function checkEnvironment(directory: string, args: string[], signal: AbortSignal) {
  const { name, values, needs: requested, expect, deadline, reportFd, program, argv } = parseCheck(args);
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
  const before = await sample();
  const network = requested ? "isolated" : record.network ?? "isolated";
  const size = { ...(record.cpus && { cpus: record.cpus }), ...(record.memoryMiB && { memoryMiB: record.memoryMiB }) };
  const deadlineMs = deadline ?? (record.image ? 900_000 : 60_000);
  using store = await history();
  return await store.track({
    mode: "fleet", program: basename(program), placement: target ?? members?.join(", ") ?? "fleet",
    workload: createHash("sha256").update(JSON.stringify([record.id, program, argv, base, expect, before])).digest("hex"), network, requested: size,
    reason: `Check ${name} in a native guest. Reads see the workspace and writes stay on the guest's work disk.`,
  }, signal, async job => {
    const report = (line: string) => { writeSync(reportFd, line + "\n"); };
    report(`fabric: job ${job.id} · checking ${name} · private writes, live reads`);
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
    const write = (stream: NodeJS.WriteStream) => (bytes: Uint8Array) => {
      job.output(bytes);
      return writeOutput(stream, bytes, job.signal);
    };
    // A root image runs on one instruction set: the required one, the pinned provider's, or ARM64 among several.
    const architecture = record.image && (needs?.architecture ?? (target ? undefined : guestArchitecture("arm64")));
    const status = await runFleet({ command, cwd: "/workspace", size, network, env: workspaceGitEnv(record) }, record.image, architecture || undefined,
      { signal: job.signal, stdout: write(process.stdout), stderr: write(process.stderr), report },
      { compact: reportFd === 2 && !!process.stderr.isTTY, mounts: [], deadlineMs, target, project, workspaceOverlay: true,
        distributed: false, ...(members && { members }), ...(needs && { needs }), stdin: false, job });
    if (!roots.length && !expect.length) return status;
    const verification = compare(before, await sample());
    job.update({ verification });
    if (verification.status !== "verified") throw new Error(verificationReport(name, verification));
    return status;
  });
}

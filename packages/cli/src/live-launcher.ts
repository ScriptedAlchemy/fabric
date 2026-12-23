import { machineStoreAt } from "@fabric/contract";

/**
 * The guest side of a job on a live Span. `fabric-job`, which the Span agent installs on every native member, gives the
 * job its own copy of the root, users, processes, network and memory limit. This wrapper does what is left before it: it
 * refuses the origin.
 */

/** Says that the job started, and in which guest by its boot ID. The submitter reads it from its own disk. */
export const startedFile = "started";

// $1 the job's folder in the guest, $2 the origin's boot ID when other members run the jobs.
// The command is read from a file. An exec whose arguments name a member's private storage would stay on the origin.
export const launchScript = `set -eu
boot=$(cat /proc/sys/kernel/random/boot_id)
if [ "$boot" = "$2" ]; then
  echo "fabric: no machine of the live Span could take this job." >&2
  exit 125
fi
command=$(cat "$1/command")
printf %s "$boot" > "$1/${startedFile}.new"
mv "$1/${startedFile}.new" "$1/${startedFile}"
eval "exec $command"
`;

/** Where a machine keeps finished setups. Only the launcher sees it: a job has none of the guest's mounts. */
const layersAt = `${machineStoreAt}/layers`;

export interface LiveBind { source: string; target: string; mode: "ro" | "rw" }

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The launcher and the job's command as shell words. The job's environment is applied over the guest's, without Span's own. */
export function jobCommandLine(command: readonly string[], { cwd, env = {}, cpus, memoryMiB, binds, disk, isolated, setup }: {
  cwd: string; env?: Readonly<Record<string, string>> | undefined; cpus: number; memoryMiB: number; binds: readonly LiveBind[];
  /** A directory the job writes a lot to, which then skips the root's overlay. */
  disk?: string | undefined;
  /** The job must not have the network its guest has. */
  isolated?: boolean | undefined;
  /** The project's setup, staged at `directory` in the guest. The job starts on what it changed. */
  setup?: { directory: string; base: string; script: string; files: readonly string[] } | undefined;
}) {
  return ["/usr/local/bin/fabric-job", "--user", "root", "--cwd", cwd, "--cpus", String(cpus), "--memory-mib", String(memoryMiB), ...(disk ? ["--disk", disk] : []),
    ...(isolated ? ["--isolated"] : []),
    ...(setup ? ["--layers", layersAt, "--base", setup.base, "--project", setup.directory, "--setup", setup.script,
      ...setup.files.flatMap(file => ["--setup-file", file])] : []),
    ...binds.flatMap(({ source, target, mode }) => ["--bind", `${source}:${target}${mode === "ro" ? ":ro" : ""}`]),
    "--", "/usr/bin/env", "-u", "FABRIC_SPAN", "-u", "FABRIC_SPAN_TARGET",
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...command].map(quote).join(" ") + "\n";
}

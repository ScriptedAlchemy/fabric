/**
 * The guest side of a job on a live Span. `fabric-job`, which the Span agent installs on every native member, gives the
 * job its own copy of the root, users, processes, network and memory limit. This wrapper does what is left before it: it
 * refuses the origin and takes an isolated job off the guest's network.
 */

/** Says that the job started, and in which guest by its boot ID. The submitter reads it from its own disk. */
export const startedFile = "started";

// $1 the job's folder in the guest, $2 the origin's boot ID when other members run the jobs, $3 isolated for a job that must
// not have the network its guest has.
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
# In a guest with a network fabric-job gives the job one. Out of reach of the guest's interface it gives only loopback.
[ "$3" != isolated ] || command="/usr/bin/unshare --net $command"
eval "exec $command"
`;

export interface LiveBind { source: string; target: string; mode: "ro" | "rw" }

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The launcher and the job's command as shell words. The job's environment is applied over the guest's, without Span's own. */
export function jobCommandLine(command: readonly string[], { cwd, env = {}, cpus, memoryMiB, binds, disk }: {
  cwd: string; env?: Readonly<Record<string, string>> | undefined; cpus: number; memoryMiB: number; binds: readonly LiveBind[];
  /** A directory the job writes a lot to, which then skips the root's overlay. */
  disk?: string | undefined;
}) {
  return ["/usr/local/bin/fabric-job", "--user", "root", "--cwd", cwd, "--cpus", String(cpus), "--memory-mib", String(memoryMiB), ...(disk ? ["--disk", disk] : []),
    ...binds.flatMap(({ source, target, mode }) => ["--bind", `${source}:${target}${mode === "ro" ? ":ro" : ""}`]),
    "--", "/usr/bin/env", "-u", "FABRIC_SPAN", "-u", "FABRIC_SPAN_TARGET",
    ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...command].map(quote).join(" ") + "\n";
}

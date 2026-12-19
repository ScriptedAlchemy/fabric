import { fstatSync, writeSync } from "node:fs";
import type { GuestNetwork } from "@fabric/contract";

export class UsageError extends Error {}

export function parseNetworkOption(value: unknown): GuestNetwork {
  if (value === undefined) return "isolated";
  if (value === "isolated" || value === "direct") return value;
  throw new UsageError("--network needs isolated or direct.");
}

export const membershipCommands = ["up", "invite", "join", "ls", "route", "approve", "revoke"] as const;

const providerUsage = "[--name NAME] [--listen IPv4:PORT] [--workspace NAME=DIR] [--application-host MODULE] [--publish-release DIR] [--publish-task FILE] [--memory-budget-mib N] [--memory-floor-mib N] [--work-disk-mib N] [--max-jobs N] [--max-runtime DURATION] [--no-announce] [--allow-guest-network]";

export const membershipUsage = `  fabric up [--fabric-name NAME] ${providerUsage}
  fabric invite --out FILE [--workspace-commands]
  fabric join [--invite-file FILE] ${providerUsage}
  fabric ls
  fabric route PROVIDER
  fabric approve PROVIDER_ID --workspace-commands
  fabric revoke PROVIDER_ID [--workspace-commands]`;

export const serviceUsage = `  fabric service install up|join [OPTIONS]
  fabric service restart
  fabric service status
  fabric service logs
  fabric service uninstall`;

export const serviceNotes = `fabric service install records the up or join command and its FABRIC_HOME, and installs a per-user service that runs that command and restarts it on failure.
An installed CLI must come from install.sh: the service runs that installation's Node and CLI, which fabric update replaces in place. A checkout's service runs the checkout. Options are the ones up and join accept, including --name, --listen, --max-jobs, --max-runtime, --memory-floor-mib, --work-disk-mib and --fabric-name.
On Linux the unit is ~/.config/systemd/user/fabric.service, started with systemctl --user enable --now. On macOS the agent is ~/Library/LaunchAgents/fabric.plist, with RunAtLoad and KeepAlive, loaded with launchctl bootstrap gui/$UID.
fabric update --preview points an existing service at the updated installation. fabric service restart loads it and stops any active jobs, so run it when the provider is idle.
A join drops --invite-file after membership is saved and reuses that FABRIC_HOME. When linger is off, install tells you to run loginctl enable-linger so the service survives logout.`;

export const shareUsage = "fabric share DIR [--as NAME] [--allow PROVIDER_ID] [--allow-all-members] [--mode ro|rw] [--snapshot] [--ttl DURATION]";

export const shellUsage = "  fabric shell [--cwd /workspace/NAME] [--cpus N] [--report-fd FD]";
export const bindgenUsage = "  fabric bindgen [--pin PUBLISHER@DIGEST] [--out FILE] [--check]";
export const workspaceBenchUsage = "fabric bench workspace (--workspace NAME ... | --local-providers N) [--rounds N] [--out DIR] [--json]";
export const speedBenchUsage = "fabric bench speed [--size-mib N] [--local-providers 2] [--out DIR] [--json]";

const durationUnits = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

// First use can transfer several GiB and build a filesystem before admission.
export const guestAdmissionMs = (hasRoot: boolean) => hasRoot ? 900_000 : 60_000;

/** The milliseconds a duration flag such as --deadline 90s or --timeout 30m names. */
export function duration(flag: string, value: string) {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value);
  const ms = Number(match?.[1]) * durationUnits[(match?.[2] ?? "s") as keyof typeof durationUnits];
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new UsageError(`--${flag} needs a positive duration in ms, s, m, or h. A bare number is seconds.`);
  }
  return ms;
}

export function reportDescriptor(value: string | undefined) {
  if (value === undefined) return;
  const fd = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(fd) || fd < 3 || fd > 0x7fffffff) {
    throw new UsageError("--report-fd needs an open descriptor of 3 or higher.");
  }
  try { fstatSync(fd); }
  catch { throw new UsageError(`Report descriptor ${fd} is not open.`); }
  try { writeSync(fd, new Uint8Array(0)); }
  catch { throw new UsageError(`Report descriptor ${fd} is not writable.`); }
  return fd;
}

export const environmentUsage = `  fabric env create NAME [--forward auto|[LOCAL:]PORT]... [--allow-dispatch [--allow-cuda WORKSPACE --cuda-image DIGEST]] [--from DIR | --live DIR | --git DIR ... [--base REF]] [--backend wasm|native-vm] [--image REF] [--on PROVIDER | --fleet | --span [--provider NAME]... | --placement project] [--requires LIST] [--cpus N] [--memory-mib N] [--idle-timeout DURATION] [--network isolated|direct]
  fabric env create NAME --from-task TASK --pin PUBLISHER@DIGEST [--live DIR | --from DIR | --git DIR ...] [--forward auto|[LOCAL:]PORT]... [--idle-timeout DURATION]
  fabric env exec NAME [--stdin] [--report-fd FD] -- COMMAND [ARG ...]
  fabric env check NAME [--on PROVIDER | --requires LIST] [--base REF] [--expect PATH=SHA256]... [--frozen [--output PATH]...] [--deadline DURATION] -- COMMAND [ARG ...]
  fabric env path NAME
  fabric env shell NAME
  fabric env list [--json]
  fabric env start|resume|stop|remove NAME
  fabric env snapshot NAME SNAPSHOT
  fabric env fork SNAPSHOT NEW_NAME
  fabric env remove-snapshot SNAPSHOT
  fabric env read|write NAME PATH`;

export const environmentNotes = `fabric env create accepts --network isolated|direct. Guests default to isolated. --network direct requests outbound access and needs the provider's --allow-guest-network approval. See fabric help run for limits by backend. --idle-timeout stops a running guest after the duration without an exec or shell; active or queued commands and an attached terminal keep it alive. Detach with Ctrl-] and reattach with fabric env shell NAME. A detached terminal is idle. Status checks do not reset the timer. --allow-dispatch lets guest programs use fabric on TERMS -- COMMAND to run isolated checks across the fleet. --allow-cuda and --cuda-image additionally authorize commands in the named host workspace with a pinned container image.
fabric dev --setup prints the workspace path without booting. --prepare runs the dependency command in the guest first.
--forward auto discovers shell listeners. --forward listens on 127.0.0.1 while the interactive shell lives, including while detached.
--from-task takes settings from pinned task metadata without running task code. Reopen the saved environment by name.
Live checks verify each --expect before and after execution. --frozen checks a private copy and publishes only declared outputs with input and output digests after success.`;

export const membershipNotes = `fabric up, fabric join and fabric service install accept --allow-guest-network to approve direct guest networking requested with --network direct. Guests are isolated by default; a provider without this opt-in refuses a direct job before reserving a guest, allocating a work disk or booting.`;

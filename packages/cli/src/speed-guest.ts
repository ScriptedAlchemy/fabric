import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { bytesPerMiB } from "@fabric/bench/speed";
import type { SpeedRow } from "@fabric/bench/speed";
import type { EnrolledProviderPool } from "@fabric/client/provider-pool";
import type { GuestJob, ProviderId } from "@fabric/contract";
import { fabricHome } from "@fabric/provider/provider-identity";
import { nativeGuest } from "./local.ts";

const shell = String.raw`before() { read -r start _ </proc/uptime; }
after() { read -r end _ </proc/uptime; printf '%s %s\n' "$start" "$end"; }
bytes="$2"
file="$3"
case "$1" in
  fill|copy)
    mkdir /speed-memory
    copies=1
    if [ "$1" = copy ]; then copies=2; fi
    mount -t tmpfs -o "size=$((bytes * copies + 8))m" none /speed-memory
    file=/speed-memory/payload
    ;;
esac
case "$1" in
  sha256)
    set -o pipefail
    before
    dd if=/dev/zero bs=1048576 count="$bytes" | sha256sum
    after
    ;;
  fill)
    before
    dd if=/dev/zero of="$file" bs=1048576 count="$bytes"
    after
    test "$(stat -c %s "$file")" = "$((bytes * 1048576))"
    ;;
  copy)
    dd if=/dev/zero of="$file" bs=1048576 count="$bytes"
    before
    dd if="$file" of="$file.copy" bs=1048576 count="$bytes"
    after
    test "$(stat -c %s "$file.copy")" = "$((bytes * 1048576))"
    ;;
  write)
    before
    dd if=/dev/zero of="$file" bs=131072 count="$((bytes * 8))"
    after
    test "$(stat -c %s "$file")" = "$((bytes * 1048576))"
    ;;
  read|readback)
    if [ "$1" = readback ]; then dd if=/dev/zero of="$file" bs=1048576 count="$bytes"; fi
    test "$(stat -c %s "$file")" -ge "$((bytes * 1048576))"
    before
    dd if="$file" of=/dev/null bs=131072 count="$((bytes * 8))"
    after
    ;;
  *) exit 2 ;;
esac
`;

function zeroDigest(mebibytes: number) {
  const block = Buffer.alloc(bytesPerMiB);
  const hash = createHash("sha256");
  for (let i = 0; i < mebibytes; i++) hash.update(block);
  return hash.digest("hex");
}

const hashProofs = new Map<number, string>();
const ops = {
  sha256: "Guest boot, parallel hashing or input from disk. Includes /dev/zero input and the pipe.",
  fill: "Memory bandwidth of a memcpy loop or guest boot time. Fills a file on guest tmpfs.",
  copy: "Instruction-level memcpy throughput. Includes the guest tmpfs read and write calls.",
  write: "A final sync, cold reads, or multiple writers.",
  read: "Cold host disk reads or simultaneous guest readers.",
  readback: "Cold reads. The synthetic file is populated immediately before timing.",
} as const;
type Op = keyof typeof ops;

export async function guestSpeed(pool: EnrolledProviderPool, request: {
  provider: ProviderId; backend: "wasm" | "native-vm"; op: Op; sizeMiB: number; memoryMiB: number;
  file: string; mounts?: GuestJob["mounts"]; root?: GuestJob["root"];
}, signal: AbortSignal) {
  const { provider, backend, op, sizeMiB, memoryMiB, file, mounts, root } = request;
  const job: GuestJob = {
    isolation: "guest", backend, cpus: 1, memoryMiB, timeoutMs: 180_000,
    where: { kind: "provider", id: provider }, command: "/bin/sh",
    args: ["-ec", shell, "fabric-speed", op, String(sizeMiB), file],
    ...(mounts?.length && { mounts }), ...(root && { root }),
  };
  const [placed] = await pool.schedule([job], {
    deadlineMs: 8000, signal,
    ...(root && { rootArchive() { throw new Error("The verified benchmark root is no longer staged"); } }),
  });
  if (!placed) throw new Error("The enrolled scheduler returned no guest outcome");
  const { outcome } = placed;
  if (outcome.status === "queued") throw new Error(outcome.reason.map(item => item.why).join("; ") || "Guest admission deadline");
  if (outcome.status !== "done") {
    throw new Error(typeof outcome.reason === "string" ? outcome.reason : `${outcome.status} ${JSON.stringify(outcome.reason)}`);
  }
  if (outcome.receipt.provider.id !== provider || outcome.receipt.backend.kind !== backend) throw new Error("Guest placement or backend mismatch");
  if (outcome.exitCode !== 0 || outcome.truncated.stdout) throw new Error(`Guest exited ${outcome.exitCode}: ${outcome.stderr.trim().slice(-240)}`);
  const lines = outcome.stdout.trim().split("\n");
  if (op === "sha256") {
    const expected = hashProofs.get(sizeMiB) ?? zeroDigest(sizeMiB);
    hashProofs.set(sizeMiB, expected);
    if (lines[0]?.split(" ")[0] !== expected) throw new Error("Guest SHA-256 proof did not match the submitted byte count");
  }
  return { transfers: outcome.receipt.transfers, bytes: sizeMiB * bytesPerMiB,
    kernel: outcome.receipt.backend.kind === "native-vm" ? outcome.receipt.backend.nativeLinuxImage : outcome.receipt.backend.wasmKernel,
    ...guestInterval(lines.at(-1), outcome.receipt.timings.execMs) };
}

function guestInterval(line: string | undefined, execMs: number) {
  const duration = /^(\d+\.\d+) (\d+\.\d+)$/.exec(line ?? "");
  if (!duration) throw new Error("Guest did not report a monotonic interval");
  const ms = Math.round((Number(duration[2]) - Number(duration[1])) * 1000);
  const measured = ms > 0 ? ms : execMs;
  if (measured <= 0) throw new Error("Guest work completed below timer resolution");
  return { ms: measured, timer: ms > 0 ? "guest uptime" : "provider execution (guest interval below 10 ms)" };
}

export async function nativeMountSpeed(sizeMiB: number, signal: AbortSignal) {
  const directory = await mkdtemp(join(fabricHome(), ".speed-native-mount-"));
  try {
    const results = [];
    const bytes = sizeMiB * bytesPerMiB;
    for (const op of ["write", "read"] as const) {
      const result = await nativeGuest(["/bin/sh", "-ec", shell, "fabric-speed", op, String(sizeMiB), "/work/payload"], {
        cpus: 1, memoryMiB: 256, signal, timeoutMs: 30_000,
        mounts: [{ host: directory, guest: "/work", readOnly: op === "read" }],
      });
      if (result.exitCode !== 0) throw new Error(`Native mounted ${op} exited ${result.exitCode}: ${result.stderr.toString().trim().slice(-240)}`);
      if ((await stat(join(directory, "payload"))).size !== bytes) throw new Error("Native directory mount did not write the requested byte count");
      results.push({ ...guestInterval(result.stdout.toString().trim().split("\n").at(-1), result.timings.execMs),
        op, bytes, kernel: result.backend.nativeLinuxImage });
    }
    return results;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export function guestLimits(op: Op) {
  return ops[op];
}

export function withCeiling(row: SpeedRow, rows: readonly SpeedRow[], ceiling: string): SpeedRow {
  const match = rows.find(item => item.id === ceiling);
  if (row.status !== "measured" || match?.status !== "measured" || match.unit !== row.unit) return row;
  return { ...row, ceiling: { id: match.id, percent: 100 * row.value / match.value } };
}

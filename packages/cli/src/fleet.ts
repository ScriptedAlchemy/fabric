import { createReadStream } from "node:fs";
import { cachedRootSource, inspectRootArchive } from "@fabric/guest/root-image";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { probeTransports, rootRdmaHelper, startRootRdma } from "@fabric/guest/rdma";
import { fabricHome } from "@fabric/provider/provider-identity";
import { defaultMemoryFloorMiB } from "@fabric/provider/host-memory";
import { parseArgs } from "node:util";
import { parseFleetJobJson } from "@fabric/contract";
import type { GuestJob, JobEvent, Mount, ProviderId } from "@fabric/contract";
import { declaredLinks, invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import { membershipWire } from "@fabric/contract/membership";
import type { EnrolledProviderPool, ScheduledJob } from "@fabric/client/provider-pool";
import { enrolledPool } from "./enrollment.ts";
import type { ContainerImageReceipt } from "./container-image.ts";
import type { GuestIo, GuestRequest } from "./local.ts";
import { processMountRefusal } from "./mount-argument.ts";
import { duration, UsageError } from "./usage.ts";

const fleetGuest = (command: string, args: readonly string[]): GuestJob => ({ isolation: "guest", where: { kind: "any" }, command, args });

function jobsFromFile(text: string) {
  return text.split(/\r?\n/).flatMap((source, index) => {
    const line = source.trim();
    if (!line || line.startsWith("#")) return [];
    if (!line.startsWith("{")) return [fleetGuest("/bin/sh", ["-c", source])];
    let document: unknown;
    try { document = membershipWire.document(new TextEncoder().encode(line)); }
    catch { document = undefined; }
    if (document !== null && typeof document === "object" && "mounts" in document && Array.isArray(document.mounts) && document.mounts.length > 0 &&
      ("isolation" in document && document.isolation === "process" ||
        "where" in document && document.where !== null && typeof document.where === "object" && "kind" in document.where && document.where.kind === "workspace")) {
      throw new UsageError(`Batch line ${index + 1}: ${processMountRefusal}`);
    }
    const job = parseFleetJobJson(line);
    if (!job.ok) {
      const hint = document === undefined ? ' Lines starting with "{" are parsed as JSON jobs.' : "";
      throw new UsageError(`Batch line ${index + 1} ${job.error.path}. ${job.error.message}${hint}`);
    }
    if (job.value.root) throw new UsageError(`Batch line ${index + 1}: use fabric run --preset fleet --root to supply the archive.`);
    if ((job.value.memoryMiB ?? 64) < 64) throw new UsageError(`Batch line ${index + 1} needs at least 64 MiB of RAM.`);
    return [job.value];
  });
}

export function describe({ outcome }: ScheduledJob): string {
  switch (outcome.status) {
    case "done": return `exit ${outcome.exitCode}`;
    case "killed": return `killed ${outcome.signal}`;
    case "queued": return `queued · ${outcome.reason.map(item => `${item.name} (${item.state}): ${item.why}`).join(" · ")}`;
    case "lost":
    case "unknown": return `${outcome.status} · ${outcome.reason}`;
    case "refused": return outcome.reason.kind === "mount-denied"
      ? `refused · mount-denied · ${outcome.reason.why}`
      : outcome.reason.kind === "no-fit"
        ? `refused · ${outcome.reason.providers.map(item => `${item.name}: ${item.why}`).join(" · ")}`
        : `refused · ${outcome.reason.kind}`;
  }
}

export async function batchCommand(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    deadline: { type: "string", default: "60s" }, json: { type: "boolean" },
  } });
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("Use fabric batch FILE [--deadline DURATION] [--json].");
  const deadlineMs = duration("deadline", values.deadline);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(positionals[0]));
  const jobs = jobsFromFile(text);
  if (!jobs.length) throw new UsageError("The batch file contains no jobs.");
  const pool = await enrolledPool();
  const started = performance.now();
  const results = await pool.schedule(jobs, { deadlineMs, signal });
  const elapsedMs = performance.now() - started;
  for (const job of results) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ type: "job", ...job })}\n`);
    } else {
      const { outcome, provider, refusals } = job;
      const finished = outcome.status === "done" || outcome.status === "killed" ? outcome : undefined;
      const receipt = finished?.receipt;
      const digest = finished?.stdout.replace(/\r?\n$/, "").split(/\r?\n/).at(-1);
      const proof = digest && /^[a-f0-9]{64}$/.test(digest) ? ` · sha256 ${digest}` : "";
      const ranOn = provider ? ` · ${provider.name}${receipt ? ` · ${receipt.backend.kind}` : ""}` : "";
      process.stdout.write(`#${job.index + 1} ${describe(job)}${ranOn}${proof}${receipt ? ` · receipt ${JSON.stringify(receipt)}` : ""}\n`);
      if (finished) {
        for (const stream of ["stdout", "stderr"] as const) {
          const output = finished[stream];
          if (!output) continue;
          const prefix = `#${job.index + 1} ${finished.receipt.provider.name} ${stream} | `;
          for (const line of output.replace(/\r?\n$/, "").split(/\r?\n/)) process[stream].write(`${prefix}${line}\n`);
        }
        if (finished.truncated.stdout || finished.truncated.stderr) process.stdout.write("  The provider truncated the captured output.\n");
      }
      for (const refusal of refusals) process.stdout.write(`  ${refusal.name} (${refusal.state}): ${refusal.why}\n`);
    }
  }
  const queued = results.filter(job => job.outcome.status === "queued").map(job => job.index);
  const done = results.filter(job => job.outcome.status === "done" && job.outcome.exitCode === 0).length;
  const failed = results.length - done - queued.length;
  process.stdout.write(values.json
    ? `${JSON.stringify({ type: "summary", done, failed, queued, deadlineMs, elapsedMs })}\n`
    : `${done} done, ${failed} failed, ${queued.length} queued · ${(elapsedMs / 1000).toFixed(2)} s` +
      (queued.length ? ` · queue deadline ${values.deadline}, still queued ${queued.map(index => `#${index + 1}`).join(", ")}` : "") + "\n");
  return done === jobs.length ? 0 : 1;
}

type FleetRootTransfer = NonNullable<NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>["onRootTransfer"]>;
interface FleetGuestOptions {
  signal: AbortSignal;
  mounts?: readonly Mount[];
  deadlineMs?: number;
  provider?: ProviderId;
  backend?: GuestJob["backend"];
  onRootTransfer?: FleetRootTransfer;
  onEvent?: (event: JobEvent) => void | Promise<void>;
  onStdin?: GuestIo["onStdin"];
}

/** assetBase locates the RoCEv2 root helper. The CLI's own build is loaded only when a root needs it and none is given. */
export async function prepareFleetGuest(archive: string | undefined, { home, signal, assetBase }: { home?: string; signal: AbortSignal; assetBase?: URL }) {
  await using roots = new AsyncDisposableStack();
  const helper = archive === undefined ? undefined :
    await rootRdmaHelper(assetBase ?? (await import("./build-dir.ts")).nodeAssetBase, signal);
  const probe = probeTransports(helper, defaultMemoryFloorMiB());
  const pool = await enrolledPool(home, helper && probe);
  const cached = roots.use(archive === undefined || !helper ? undefined :
    await cachedRootSource(archive, join(home ?? fabricHome(), "roots")).catch(() => undefined));
  const root = archive === undefined ? undefined : cached?.root ?? await inspectRootArchive(archive, signal);
  const local = declaredLinks(pool.self);
  const rootRdma: NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>["rootRdma"] =
    archive === undefined || !helper ? undefined : async (offer, root, target, signal) => {
      const { candidates } = await selectTransports(local, target, { kind: "rocev2", probe });
      signal.throwIfAborted();
      const image = cached?.builder === offer.builder ? cached : undefined;
      return candidates.flatMap(candidate => {
        if (candidate.kind !== "rocev2") return [];
        const link = { sender: candidate.local, receiver: candidate.remote };
        return [{
          request: { links: [link], ...(image && { builder: image.builder }) },
          failed: () => invalidateTransportSelection(local, target, "rocev2"),
          async send(ports: readonly number[], secret: string, signal: AbortSignal) {
            const child = startRootRdma(helper.path, ["send", image?.image ?? archive, String(image ? root.imageBytes : root.archiveBytes),
              root.sha256, String(defaultMemoryFloorMiB()), link.sender, link.receiver, String(ports[0])], secret, signal);
            try {
              const line = await child.lines.next();
              const result = await child.completion;
              signal.throwIfAborted();
              const ns = /^OK ([0-9]+)$/.exec(line.value ?? "")?.[1];
              return result.code === 0 && ns ? { transferMs: Number(ns) / 1e6 }
                : { reason: result.reason || "The RDMA sender did not verify the transfer", ...(result.code === 75 && { notDispatched: true as const }) };
            } finally {
              child.stop();
              await child.completion;
            }
          },
        }];
      });
    };
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  async function scheduleMany(requests: readonly Omit<GuestRequest, "root">[],
    { signal, mounts, deadlineMs = 60_000, provider, providers, backend, onRootTransfer, onEvent, onStdin }:
    Omit<FleetGuestOptions, "onEvent" | "onStdin"> & Pick<NonNullable<Parameters<EnrolledProviderPool["schedule"]>[1]>, "providers" | "onEvent" | "onStdin">) {
    if (closing) throw new Error("The prepared fleet is closed");
    const guests = requests.map(({ command, size, cwd, env, user, timeoutMs }): GuestJob => ({
      ...fleetGuest(command[0], command.slice(1)), ...size, ...(root && { root }), ...(cwd !== undefined && { cwd }),
      ...(env !== undefined && { env }), ...(user !== undefined && { user }), ...(timeoutMs !== undefined && { timeoutMs }),
      ...(provider && { where: { kind: "provider", id: provider } }), ...(backend && { backend }), ...(mounts?.length && { mounts }),
    }));
    const scheduled = pool.schedule(guests, { signal, deadlineMs,
      ...(provider ? { providers: new Set([provider]) } : providers ? { providers } : {}),
      ...(archive !== undefined && { rootArchive: () => createReadStream(archive, { highWaterMark: 1024 * 1024, signal }) }),
      ...(rootRdma && { rootRdma, ...(cached && { rootBuilder: cached.builder }) }),
      ...(onRootTransfer && { onRootTransfer }),
      ...(onEvent && { onEvent }), ...(onStdin && { onStdin }),
    });
    pending.add(scheduled);
    try { return await scheduled; }
    finally { pending.delete(scheduled); }
  }
  const pinned = roots.move();
  let closed: Promise<void> | undefined;
  return { pool, root, scheduleMany, [Symbol.asyncDispose]() {
    closing = true;
    return closed ??= Promise.allSettled([...pending]).then(() => pinned.disposeAsync());
  }, async schedule(request: Omit<GuestRequest, "root">,
    { onEvent, onStdin, ...options }: FleetGuestOptions) {
    const [job] = await scheduleMany([request], { ...options,
      ...(onEvent && { onEvent: (_index, event) => onEvent(event) }),
      ...(onStdin && { onStdin: (_index, writer) => onStdin(writer) }),
    });
    if (!job) throw new Error("The scheduler returned no outcome.");
    return job;
  } };
}

/** Schedules one guest job with this machine's enrollment, as fabric run --preset fleet does. */
export async function scheduleFleetGuest(request: GuestRequest, options: FleetGuestOptions & { home?: string }) {
  await using fleet = await prepareFleetGuest(request.root, options);
  return await fleet.schedule(request, options);
}

export async function runFleet(request: GuestRequest, { signal, stdout, stderr, report, onStdin }: GuestIo,
  { mounts, deadlineMs, image }: { mounts: readonly Mount[]; deadlineMs: number; image?: ContainerImageReceipt }) {
  // Output is written as it arrives and in full. The outcome's own copy is capped, so it is printed only when nothing was streamed.
  let streamed = false;
  const job = await scheduleFleetGuest(request, { signal, mounts, deadlineMs, onStdin, onRootTransfer: ({ provider, bytes, transferMs, buildMs, protocol, kind }) => {
    const received = `fabric: ${provider} received ${bytes} root ${kind} bytes in ${Number(transferMs.toFixed(3))} ms${protocol === "rdma" ? " over RoCEv2" : ""}`;
    report(received + (kind === "archive" ? ` and built the root image in ${buildMs} ms.` : "."));
  }, onEvent: event => {
    if (event.type !== "output") return;
    streamed = true;
    return (event.stream === "stdout" ? stdout : stderr)(event.data);
  } });
  const { outcome } = job;
  if (outcome.status === "done" || outcome.status === "killed") {
    if (!streamed) {
      await stdout(Buffer.from(outcome.stdout));
      await stderr(Buffer.from(outcome.stderr));
    }
    const { receipt } = outcome;
    report(`fabric: receipt ${JSON.stringify(image && receipt.kind === "guest" && receipt.root
      ? { ...receipt, root: { ...receipt.root, image } }
      : receipt)}`);
    if (!streamed && (outcome.truncated.stdout || outcome.truncated.stderr)) report("fabric: The provider truncated the captured output.");
  }
  if (outcome.status !== "done") report(`fabric: ${describe(job)}`);
  if (outcome.status === "queued") report(`fabric: No provider admitted the job within the ${deadlineMs / 1000} s queue deadline. Pass --deadline to wait longer.`);
  for (const refusal of job.refusals) report(`fabric: ${refusal.name} (${refusal.state}): ${refusal.why}`);
  return outcome.status === "done" ? outcome.exitCode : 1;
}

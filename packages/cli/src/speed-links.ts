import { randomUUID } from "node:crypto";
import { bytesPerMiB } from "@fabric/bench/speed";
import type { SpeedLink, SpeedRow } from "@fabric/bench/speed";
import type { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { parseExportName, parseGuestRoot } from "@fabric/contract";
import { field, isRecord } from "@fabric/contract/wire";
import type { enrolledWorkspaces } from "./shell.ts";
import { pageWork } from "./speed-files.ts";
import { resourceRefusal, unmeasured } from "./speed-host.ts";
import { wholeStream } from "./speed-socket.ts";
import { guestLimits, guestSpeed, withCeiling } from "./speed-guest.ts";
import { parseHostDetails, remoteSpeed } from "./speed-remote.ts";
import type { SpeedPeer } from "./speed-remote.ts";

interface Transfer { bytes: number; ms: number }
interface PageRun { size: number; requesters: number; reads: number; ms: number }
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function transferData(value: unknown, bytes: number): Transfer {
  if (!isRecord(value) || value.bytes !== bytes || !positive(value.ms)) throw new Error("Invalid transfer timing or byte count");
  return { bytes, ms: value.ms };
}

/** A socket stream may stop before its size when its time is spent. The bytes it carried are the ones the rate uses. */
function streamData(value: unknown, bytes: number): Transfer {
  if (!isRecord(value) || !positive(value.ms) || typeof value.bytes !== "number" || !wholeStream(value.bytes, bytes)) {
    throw new Error("Invalid stream timing or byte count");
  }
  return { bytes: value.bytes, ms: value.ms };
}

function pageData(value: unknown, size: number, requesters: number, bytes: number): PageRun {
  const reads = Math.min(256, Math.max(4, Math.ceil(bytes / size / requesters)));
  if (!isRecord(value) || !positive(value.ms) || value.size !== size || value.requesters !== requesters || value.reads !== reads) {
    throw new Error("Invalid page-fetch timing or request count");
  }
  return { size, requesters, reads, ms: value.ms };
}

function socketAdmission(value: unknown) {
  if (!isRecord(value) || typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      typeof value.secret !== "string" || !/^[a-f0-9]{64}$/.test(value.secret)) throw new Error("Invalid speed listener admission");
  return { port: value.port, secret: value.secret };
}

export async function measureLink({ session, pool, rows, kernels, source, destination, link, url, sizeMiB, measureMount, availableLinks, signal }: {
  session: Awaited<ReturnType<typeof enrolledWorkspaces>>["session"];
  pool: EnrolledProviderPool;
  rows: SpeedRow[];
  kernels: Set<string>;
  source: SpeedPeer;
  destination: SpeedPeer;
  link: SpeedLink;
  url: string;
  sizeMiB: number;
  measureMount: boolean;
  availableLinks: readonly SpeedLink[];
  signal: AbortSignal;
}) {
  const bytes = sizeMiB * bytesPerMiB;
  const requester = remoteSpeed(session, source.cwd, source.target);
  const server = remoteSpeed(session, destination.cwd, destination.target);
  const identity = `${source.view.capabilities.name}@${link.source}/${destination.view.capabilities.name}@${link.destination}`;
  const id = (path: string, resource: string) => `${identity}/${path}/${resource}`;
  const label = (path: string, resource: string, doesNotShow: string) => ({ id: id(path, resource), resource, path, link, doesNotShow });
  const skip = (path: string, resource: string, doesNotShow: string, reason: string) => {
    rows.push({ ...label(path, resource, doesNotShow), status: "skipped", reason });
  };
  const fail = (path: string, resource: string, doesNotShow: string, error: unknown) => {
    signal.throwIfAborted();
    rows.push({ ...label(path, resource, doesNotShow), ...unmeasured(error) });
  };
  function speed(path: string, resource: string, limits: string, transfer: Transfer, ceiling?: string) {
    const row: SpeedRow = { ...label(path, resource, limits), status: "measured", bytes: transfer.bytes, unit: "MiB/s",
      value: transfer.bytes / bytesPerMiB * 1000 / transfer.ms };
    rows.push(ceiling ? withCeiling(row, rows, ceiling) : row);
  }

  const rawSocket = "Concurrent streams, Fabric request parsing or application work. Measures a download on one Node connection, stopped at the selected size or after about 20 seconds.";
  for (const [path, tls] of [["TCP stream", false], ["TLS stream", true]] as const) {
    try {
      let rate: Transfer | undefined;
      await server.withService({ op: "listen", local: link.destination, peer: link.source, tls, sizeMiB }, signal, async ready => {
        rate = streamData(await requester.request({ op: "receive", local: link.source, peer: link.destination, sizeMiB,
          ...(tls && { pin: destination.target.id }), ...socketAdmission(ready) }, signal), bytes);
      });
      if (!rate) throw new Error("No speed stream transfer");
      speed(path, "bulk read", rawSocket, rate, tls ? id("TCP stream", "bulk read") : undefined);
    } catch (error) { fail(path, "bulk read", rawSocket, error); }
  }

  const rawPath = "raw RoCEv2";
  const rawLimits = "Fabric framing and export processing. Authenticated queue-pair setup is outside the timed loop.";
  const pageName = (size: number, requesters: number) => `${size === 4096 ? "4 KiB" : "2 MiB"} fetch, ${requesters} requester${requesters === 1 ? "" : "s"}`;
  function pages(path: string, limits: string, sample: PageRun, withRawCeiling: boolean) {
    const { size, requesters, reads, ms } = sample;
    const name = pageName(size, requesters);
    const entries = [
      { resource: `${name} latency`, value: ms / reads, unit: "ms" },
      { resource: `${name} rate`, value: reads * requesters / ms * 1000, unit: "pages/s" },
    ] as const;
    for (const { resource, value, unit } of entries) {
      const row: SpeedRow = { ...label(path, resource, limits), status: "measured", bytes: size, value, unit };
      rows.push(withRawCeiling ? withCeiling(row, rows, id(rawPath, resource)) : row);
    }
  }

  const hasRdma = source.rdma.includes(link.source) && destination.rdma.includes(link.destination) && link.kind !== "local-socket";
  const rdmaReason = "needs RDMA: both endpoints must advertise active RoCEv2 interfaces on this link";
  for (const { size, requesters } of pageWork) {
    const name = pageName(size, requesters);
    if (!hasRdma) {
      for (const metric of ["latency", "rate"]) skip(rawPath, `${name} ${metric}`, rawLimits, rdmaReason);
      continue;
    }
    try {
      let page: PageRun | undefined;
      await server.withService({ op: "raw-listen", local: link.destination, peer: link.source, sizeMiB, size, requesters }, signal, async ready => {
        page = pageData(await requester.request({ op: "raw-connect", local: link.source, peer: link.destination, sizeMiB, size, requesters,
          ...socketAdmission(ready) }, signal), size, requesters, bytes);
      });
      if (!page) throw new Error("No raw page-fetch result");
      pages(rawPath, rawLimits, page, false);
      if (size === 2 * bytesPerMiB && requesters === 4) speed(rawPath, "bulk read", rawLimits, {
        bytes: page.size * page.requesters * page.reads, ms: page.ms,
      });
    } catch (error) {
      for (const metric of ["latency", "rate"]) fail(rawPath, `${name} ${metric}`, rawLimits, error);
    }
  }
  if (!hasRdma) skip(rawPath, "bulk read", rawLimits, rdmaReason);

  const fabricSize = Math.min(sizeMiB, 128);
  const fabricBytes = fabricSize * bytesPerMiB;
  const enrolledLimits = "Guest overhead or cold disk. Reads a warm, granted export through the production file client.";
  const name = `speed-${randomUUID()}`;
  const exportName = parseExportName(name);
  if (!exportName.ok) throw new Error(exportName.error.message);
  try {
    await server.withService({ op: "export", sizeMiB: fabricSize, peer: source.target.id, name }, signal, async ready => {
      if (ready !== true) throw new Error("Speed export did not announce readiness");
      for (const [path, rdma] of [["Fabric pinned TLS", false], ["Fabric RoCEv2", true]] as const) {
        if (rdma && !hasRdma) {
          skip(path, "bulk read", enrolledLimits, rdmaReason);
          for (const { size, requesters } of pageWork) for (const metric of ["latency", "rate"]) {
            skip(path, `${pageName(size, requesters)} ${metric}`, enrolledLimits, rdmaReason);
          }
          continue;
        }
        try {
          const target = { id: destination.target.id, url, ...(rdma && { links: destination.target.links?.filter(link => link.url === url) }) };
          const response = await requester.request({ op: "filesystem", target, local: link.source, sizeMiB: fabricSize, rdma, name }, signal);
          if (isRecord(response) && typeof response.reason === "string" && response.reason.startsWith("needs RDMA")) {
            skip(path, "bulk read", enrolledLimits, response.reason);
            for (const { size, requesters } of pageWork) for (const metric of ["latency", "rate"]) {
              skip(path, `${pageName(size, requesters)} ${metric}`, enrolledLimits, response.reason);
            }
            continue;
          }
          if (!isRecord(response) || !Array.isArray(response.samples) || response.samples.length !== pageWork.length) {
            throw new Error("Missing Fabric filesystem results");
          }
          const rawSamples = response.samples;
          const samples = pageWork.map(({ size, requesters }, index) => pageData(rawSamples[index], size, requesters, fabricBytes));
          speed(path, "bulk read", enrolledLimits, transferData(response, fabricBytes), id(rdma ? rawPath : "TLS stream", "bulk read"));
          for (const sample of samples) pages(path, enrolledLimits, sample, rdma);
        } catch (error) { fail(path, "bulk read", enrolledLimits, error); }
      }

      if (!measureMount) return;
      for (const op of ["read", "write"] as const) {
        const path = "Wasm mounted export";
        const resource = `bulk ${op}`;
        try {
          const mountSize = Math.min(sizeMiB, 64);
          const result = await guestSpeed(pool, {
            provider: source.target.id, backend: "wasm", op, sizeMiB: mountSize, memoryMiB: 256,
            file: op === "read" ? "/work/source" : "/work/guest-output",
            mounts: [{ export: exportName.value, at: "/work", mode: op === "read" ? "ro" : "rw" }],
          }, signal);
          kernels.add(result.kernel);
          const [route, alternate] = result.transfers.filter(transfer => transfer.kind === "mount");
          const link = route?.links[0];
          if (!route || !link || alternate) throw new Error("The mounted job did not report one stable transport");
          const actual = availableLinks.find(candidate => candidate.source === link.sender && candidate.destination === link.receiver);
          if (!actual) throw new Error(`Mounted link from ${link.sender} to ${link.receiver} was not measured`);
          rows.push({ ...label(`Wasm mounted export (${route.protocol === "rdma" ? "RoCEv2" : "pinned TLS"})`,
            resource, `${guestLimits(op)} Timer: ${result.timer}.`), link: actual,
            status: "measured", bytes: result.bytes, unit: "MiB/s", value: result.bytes / bytesPerMiB * 1000 / result.ms });
        } catch (error) { fail(path, resource, guestLimits(op), error); }
      }
    }, true);
  } catch (error) {
    fail("Fabric export", "bulk and page reads", enrolledLimits, error);
  }
  const rootLimit = "Root-image build time, guest boot and execution. Times the verified archive transfer only.";
  for (const [path, rdma] of [["fleet root TLS", false], ["fleet root RoCEv2", true]] as const) {
    if (!source.kvm) { skip(path, "root transfer", rootLimit, "needs KVM: archive receiver cannot build a native guest root"); continue; }
    if (rdma && !hasRdma) { skip(path, "root transfer", rootLimit, rdmaReason); continue; }
    const origin = [source.target.url, ...(source.target.links ?? []).map(item => item.url)].find(item => new URL(item).hostname === link.source);
    if (!origin || !source.view.offer.roots) {
      skip(path, "root transfer", rootLimit, "Receiver does not offer native root staging on this link");
      continue;
    }
    let cleanup: Record<string, unknown> | undefined;
    try {
      const inspected = parseHostDetails(await requester.request({ op: "inspect" }, signal));
      const refusal = resourceRefusal(inspected.host);
      if (refusal) { skip(path, "root transfer", rootLimit, refusal); continue; }
      const rootSize = Math.min(sizeMiB, 256);
      const result = await server.request({ op: "root", sizeMiB: rootSize, peer: source.target.id, url: origin,
        local: link.destination, destination: link.source, rdma }, signal, message => {
        const stage = field(message, "rootStage");
        if (isRecord(stage) && typeof stage.digest === "string" && typeof stage.job === "string" &&
            stage.owner === destination.target.id) cleanup = stage;
      });
      if (!isRecord(result)) throw new Error("Missing root transfer timing");
      if (typeof result.reason === "string" && result.reason.startsWith("needs RDMA")) {
        skip(path, "root transfer", rootLimit, result.reason);
        continue;
      }
      if (rdma && result.protocol === "tls") {
        skip(path, "root transfer", rootLimit, "RoCEv2 setup fell back to pinned TLS");
        continue;
      }
      const root = parseGuestRoot(result.root);
      if (!root.ok || !cleanup || cleanup.digest !== root.value.sha256 || !positive(result.transferMs) ||
          result.bytes !== root.value.archiveBytes || result.kind !== "archive" || result.protocol !== (rdma ? "rdma" : "tls")) {
        throw new Error("Root transfer did not verify its archive, byte count and selected transport");
      }
      speed(path, "root transfer", rootLimit, { bytes: root.value.archiveBytes, ms: result.transferMs },
        id(rdma ? rawPath : "TLS stream", "bulk read"));
      if (path === "fleet root TLS" && link.kind !== "direct") {
        for (const op of ["read", "write"] as const) {
          const surface = op === "read" ? "native read-only image" : "native RAM overlay";
          try {
            const result = await guestSpeed(pool, { provider: source.target.id, backend: "native-vm", op,
              sizeMiB: rootSize, memoryMiB: Math.max(512, rootSize * 3 + 128),
              file: op === "read" ? "/source" : "/speed-overlay", root: root.value }, signal);
            kernels.add(result.kernel);
            speed(surface, `bulk ${op}`, `${guestLimits(op)} Timer: ${result.timer}.`, result);
          } catch (error) { fail(surface, `bulk ${op}`, guestLimits(op), error); }
        }
      }
    } catch (error) { fail(path, "root transfer", rootLimit, error); }
    finally {
      if (cleanup) {
        try { await requester.request({ op: "discard-root", ...cleanup }, AbortSignal.timeout(45_000)); }
        catch (error) { fail(path, "root cleanup", rootLimit, error); }
      }
    }
  }

}

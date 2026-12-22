import type { Readable } from "node:stream";
import { guestRootHeader, parseGuestImageFetchJson, parseJobOutcomeJson, parseRootRdmaFrame, readLines, rootRdmaHeader } from "@fabric/contract";
import type { DataTransfer, GuestImageFetch, GuestImageRoot, GuestRoot, JobId, RootRdmaRequest } from "@fabric/contract";
import { membershipBodyLimit } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import type { LinkInterface } from "@fabric/contract/transports";
import { pinnedRequest, readMembershipBody, socketTransferLink } from "@fabric/contract/membership-tls";

type Transfer = DataTransfer & { transferMs: number; buildMs: number; bytes: number; kind: "archive" | "image" };
type StageResult = { status: "ready"; transfer?: Transfer } | { status: "busy" | "failed"; reason: string };

export async function stageGuestRoot(target: ProviderAddress, grant: string, id: JobId, root: GuestRoot,
  archive: () => Readable, signal: AbortSignal, rdma: readonly RdmaRootSource[] = [], localLinks?: readonly LinkInterface[]): Promise<StageResult> {
  for (const source of rdma) {
    try {
      const prepared = await stageRdmaRoot(target, grant, id, root, source, signal, localLinks);
      if (prepared !== undefined) {
        if (prepared.status === "failed") source.failed?.();
        return prepared;
      }
    } catch (error) {
      if (!signal.aborted) source.failed?.();
      throw error;
    }
    source.failed?.();
  }
  let sending = false;
  const response = await pinnedRequest(target, `/v1/guest-roots/${target.id}/${id}`, { signal, localLinks, method: "PUT",
    headers: { authorization: `Bearer ${grant}`, expect: "100-continue", "content-type": "application/octet-stream",
      "content-length": root.archiveBytes, [guestRootHeader]: JSON.stringify(root) },
    body: () => { sending = true; return archive(); },
  });
  try {
    if (response.statusCode === 204) {
      const header = response.headers["server-timing"];
      const timing = typeof header === "string" ? /^root-transfer;dur=(\d+), root-build;dur=(\d+)$/.exec(header) : null;
      return { status: "ready" as const, ...(sending && timing ? { transfer: { transferMs: Number(timing[1]), buildMs: Number(timing[2]), bytes: root.archiveBytes, protocol: "tls" as const, links: [socketTransferLink(response.socket, "sender")], kind: "archive" as const } } : {}) };
    }
    return await rootRefusal(response, !sending);
  } finally {
    response.destroy();
  }
}


/** Have a provider fetch an image by its digest. The submitter sends only its name. */
export async function stageGuestImage(target: ProviderAddress, grant: string, id: JobId, root: GuestImageRoot, signal: AbortSignal,
  localLinks?: readonly LinkInterface[]): Promise<{ status: "ready"; fetched?: GuestImageFetch } | Exclude<StageResult, { status: "ready" }>> {
  const response = await pinnedRequest(target, `/v1/guest-roots/${target.id}/${id}`, { signal, localLinks, method: "POST",
    headers: { authorization: `Bearer ${grant}`, [guestRootHeader]: JSON.stringify(root) } });
  try {
    if (response.statusCode === 204) return { status: "ready" };
    if (response.statusCode !== 200) return await rootRefusal(response, true);
    const fetched = parseGuestImageFetchJson((await readMembershipBody(response, membershipBodyLimit)).toString());
    if (!fetched.ok) throw new Error("Invalid response to image staging");
    return { status: "ready", fetched: fetched.value };
  } finally {
    response.destroy();
  }
}

export interface RdmaRootSource {
  request: RootRdmaRequest;
  failed?(): void;
  send(ports: readonly number[], secret: string, signal: AbortSignal): Promise<{ transferMs: number } | { reason: string; notDispatched?: true }>;
}

async function stageRdmaRoot(target: ProviderAddress, grant: string, id: JobId, root: GuestRoot, source: RdmaRootSource, signal: AbortSignal, localLinks?: readonly LinkInterface[]): Promise<StageResult | undefined> {
  const response = await pinnedRequest(target, `/v1/guest-roots/${target.id}/${id}`, { signal, localLinks, method: "POST",
    headers: { authorization: `Bearer ${grant}`, [guestRootHeader]: JSON.stringify(root), [rootRdmaHeader]: JSON.stringify(source.request) } });
  try {
    if (response.statusCode === 204) return { status: "ready" as const };
    if (response.statusCode !== 200) return await rootRefusal(response, true);
    const lines = readLines(response)[Symbol.asyncIterator]();
    const first = parseRootRdmaFrame((await lines.next()).value ?? "");
    if (!first.ok) throw new Error("Invalid response to RDMA root staging");
    if (first.value.status === "fallback" && (await lines.next()).done && response.complete) return undefined;
    if (first.value.status !== "connect" || first.value.ports.length !== source.request.links.length) {
      throw new Error("Missing RDMA connection details");
    }
    const sent = await source.send(first.value.ports, first.value.secret, signal);
    const last = parseRootRdmaFrame((await lines.next()).value ?? "");
    if (!last.ok || !(await lines.next()).done || !response.complete) throw new Error("The RDMA root staging result was lost");
    if (last.value.status === "fallback") {
      if ("reason" in sent && sent.notDispatched) return undefined;
      return { status: "failed", reason: "The RoCEv2 root transfer may have dispatched before the receiver failed" };
    }
    if (last.value.status === "failed") return last.value;
    if ("reason" in sent) return { status: "failed" as const, reason: sent.reason };
    if (last.value.status !== "ready") throw new Error("Invalid RDMA root staging result");
    return { status: "ready", transfer: { transferMs: sent.transferMs, buildMs: last.value.buildMs, protocol: "rdma", links: source.request.links,
      ...(source.request.builder ? { kind: "image" as const, bytes: root.imageBytes } : { kind: "archive" as const, bytes: root.archiveBytes }) } };
  } finally {
    response.destroy();
  }
}


async function rootRefusal(response: Awaited<ReturnType<typeof pinnedRequest>>, canRetry: boolean): Promise<StageResult> {
  const body = await readMembershipBody(response, membershipBodyLimit);
  const parsed = parseJobOutcomeJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
  const reason = parsed.ok && parsed.value.status === "refused" && parsed.value.reason.kind === "no-fit"
    ? parsed.value.reason.providers.map(provider => provider.why).join("; ") : `Root staging returned HTTP ${response.statusCode}`;
  return { status: canRetry && response.statusCode === 429 ? "busy" : "failed", reason };
}

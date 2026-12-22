import { absolutePathAt, providerIdAt } from "./identifiers.ts";
import { maxRootRdmaLinks } from "./root-rdma.ts";
import type { ParseResult, ProviderId } from "./types.ts";
import { arrayAt, child, fail, literalAt, ok, onlyFields, recordAt } from "./validation.ts";

export interface TransferLink {
  /** The endpoint that submitted the job, staged the root, or issued the mount request. */
  readonly sender: string;
  readonly receiver: string;
}

export interface DataTransfer {
  readonly protocol: "tls" | "rdma";
  readonly links: readonly TransferLink[];
}

export type JobTransfer = DataTransfer & (
  | { readonly kind: "job" | "root" }
  | { readonly kind: "mount"; readonly at: `/${string}` }
  | { readonly kind: "span-link"; readonly protocol: "tls"; readonly peer: ProviderId;
      readonly sent: SpanStreamBytes; readonly received: SpanStreamBytes }
);

export interface SpanStreamBytes {
  readonly stdin?: number;
  readonly stdout: number;
  readonly stderr: number;
  readonly credit: number;
}

function streamBytesAt(value: unknown, path: string): ParseResult<SpanStreamBytes> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["stdin", "stdout", "stderr", "credit"], path);
  if (extra) return extra;
  const { stdin, stdout, stderr, credit } = record.value;
  const count = (bytes: unknown): bytes is number => typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0;
  return (stdin === undefined || count(stdin)) && count(stdout) && count(stderr) && count(credit) ?
    ok({ stdout, stderr, credit, ...(stdin !== undefined && { stdin }) }) :
    fail(path, "invalid-value", "Expected nonnegative Span stream byte counts.");
}

function addressAt(value: unknown, path: string): ParseResult<string> {
  if (typeof value === "string" && /^[0-9a-f:.]+$/i.test(value)) {
    try {
      const host = new URL(value.includes(":") ? `http://[${value}]/` : `http://${value}/`).hostname;
      if (value.includes(":") || host === value) return ok(value);
    } catch {}
  }
  return fail(path, "invalid-value", "Expected an IP address.");
}

export function jobTransfersAt(value: unknown, path: string, process: boolean): ParseResult<readonly JobTransfer[]> {
  const entries = arrayAt(value, path);
  if (!entries.ok) return entries;
  const transfers: JobTransfer[] = [];
  for (const [index, item] of entries.value.entries()) {
    const location = child(path, index);
    const record = recordAt(item, location);
    if (!record.ok) return record;
    const kind = literalAt(record.value.kind, ["job", "root", "mount", "span-link"], child(location, "kind"));
    if (!kind.ok) return kind;
    const extra = onlyFields(record.value, ["kind", "protocol", "links", ...(kind.value === "mount" ? ["at"] :
      kind.value === "span-link" ? ["peer", "sent", "received"] : [])], location);
    if (extra) return extra;
    const protocol = literalAt(record.value.protocol, ["tls", "rdma"], child(location, "protocol"));
    if (!protocol.ok) return protocol;
    if ((process && kind.value !== "job") || ((kind.value === "job" || kind.value === "span-link") && protocol.value !== "tls")) {
      return fail(location, "invalid-value", "This job cannot have that transfer.");
    }
    const linkPath = child(location, "links");
    const linkList = arrayAt(record.value.links, linkPath);
    if (!linkList.ok) return linkList;
    const limit = kind.value === "root" && protocol.value === "rdma" ? maxRootRdmaLinks : 1;
    if (!linkList.value.length || linkList.value.length > limit) {
      return fail(linkPath, "invalid-value", `Expected one to ${limit} links.`);
    }
    const links: TransferLink[] = [];
    for (const [index, item] of linkList.value.entries()) {
      const endpointPath = child(linkPath, index);
      const link = recordAt(item, endpointPath);
      if (!link.ok) return link;
      const extra = onlyFields(link.value, ["sender", "receiver"], endpointPath);
      if (extra) return extra;
      const sender = addressAt(link.value.sender, child(endpointPath, "sender"));
      if (!sender.ok) return sender;
      const receiver = addressAt(link.value.receiver, child(endpointPath, "receiver"));
      if (!receiver.ok) return receiver;
      links.push({ sender: sender.value, receiver: receiver.value });
    }
    if (kind.value === "mount") {
      const at = absolutePathAt(record.value.at, child(location, "at"));
      if (!at.ok) return at;
      transfers.push({ kind: kind.value, at: at.value, protocol: protocol.value, links });
    } else if (kind.value === "span-link") {
      const peer = providerIdAt(record.value.peer, child(location, "peer"));
      if (!peer.ok) return peer;
      if (transfers.some(transfer => transfer.kind === "span-link" && transfer.peer === peer.value)) {
        return fail(location, "invalid-value", "A Span transfer peer must occur once.");
      }
      const sent = streamBytesAt(record.value.sent, child(location, "sent"));
      if (!sent.ok) return sent;
      const received = streamBytesAt(record.value.received, child(location, "received"));
      if (!received.ok) return received;
      transfers.push({ kind: kind.value, protocol: "tls", peer: peer.value, sent: sent.value, received: received.value, links });
    } else {
      if (transfers.some(transfer => transfer.kind === kind.value)) {
        return fail(location, "invalid-value", "The job or root transfer must occur once.");
      }
      transfers.push({ kind: kind.value, protocol: protocol.value, links });
    }
  }
  return ok(transfers);
}

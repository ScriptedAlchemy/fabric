import { sha256At } from "./identifiers.ts";
import type { ParseResult, Sha256 } from "./types.ts";
import { arrayAt, child, fail, jsonParser, numberAt, ok, onlyFields, recordAt, stringAt } from "./validation.ts";

export const rootRdmaHeader = "x-fabric-root-rdma";
export const maxRootRdmaLinks = 2;

export interface RootRdmaOffer {
  readonly addresses: readonly string[];
  readonly builder: Sha256;
}

export interface RootRdmaLink {
  readonly sender: string;
  readonly receiver: string;
}

export interface RootRdmaRequest {
  readonly links: readonly RootRdmaLink[];
  /** Present when sending the image. An archive requires no builder identity. */
  readonly builder?: Sha256;
}

export type RootRdmaFrame =
  | { readonly status: "connect"; readonly ports: readonly number[]; readonly secret: Sha256 }
  | { readonly status: "ready"; readonly transferMs: number; readonly buildMs: number }
  | { readonly status: "fallback" }
  | { readonly status: "failed"; readonly reason: string };

function ipv4At(value: unknown, path: string): ParseResult<string> {
  if (typeof value !== "string") return fail(path, "invalid-value", "Expected an IPv4 address.");
  const octets = value.split(".");
  if (octets.length !== 4 || !octets.every(octet => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255) ||
      Number(octets[0]) === 0 || Number(octets[0]) === 127 || Number(octets[0]) >= 224) {
    return fail(path, "invalid-value", "Expected a unicast IPv4 address.");
  }
  return ok(value);
}

function listAt<T>(value: unknown, path: string, parse: (value: unknown, path: string) => ParseResult<T>, limit: number): ParseResult<T[]> {
  const list = arrayAt(value, path);
  if (!list.ok) return list;
  if (!list.value.length || list.value.length > limit) return fail(path, "invalid-value", `Expected one to ${limit} entries.`);
  const items: T[] = [];
  for (const [index, entry] of list.value.entries()) {
    const item = parse(entry, child(path, index));
    if (!item.ok) return item;
    items.push(item.value);
  }
  return ok(items);
}

export function rootRdmaOfferAt(value: unknown, path: string): ParseResult<RootRdmaOffer> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["addresses", "builder"], path);
  if (extra) return extra;
  const addresses = listAt(record.value.addresses, child(path, "addresses"), ipv4At, 32);
  if (!addresses.ok) return addresses;
  const builder = sha256At(record.value.builder, child(path, "builder"));
  return builder.ok ? ok({ addresses: addresses.value, builder: builder.value }) : builder;
}

function linkAt(value: unknown, path: string): ParseResult<RootRdmaLink> {
  const record = recordAt(value, path);
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["sender", "receiver"], path);
  if (extra) return extra;
  const sender = ipv4At(record.value.sender, child(path, "sender"));
  if (!sender.ok) return sender;
  const receiver = ipv4At(record.value.receiver, child(path, "receiver"));
  if (!receiver.ok) return receiver;
  return sender.value === receiver.value ? fail(path, "invalid-value", "The link endpoints must differ.")
    : ok({ sender: sender.value, receiver: receiver.value });
}

export const parseRdmaLink = jsonParser(value => linkAt(value, "$"));

export const parseRootRdmaRequest = jsonParser((value: unknown): ParseResult<RootRdmaRequest> => {
  const record = recordAt(value, "$");
  if (!record.ok) return record;
  const extra = onlyFields(record.value, ["links", "builder"], "$");
  if (extra) return extra;
  const links = listAt(record.value.links, "$.links", linkAt, maxRootRdmaLinks);
  if (!links.ok) return links;
  if (new Set(links.value.map(link => link.sender)).size !== links.value.length ||
      new Set(links.value.map(link => link.receiver)).size !== links.value.length) {
    return fail("$.links", "invalid-value", "Link endpoints must be unique.");
  }
  if (!Object.hasOwn(record.value, "builder")) return ok({ links: links.value });
  const builder = sha256At(record.value.builder, "$.builder");
  return builder.ok ? ok({ links: links.value, builder: builder.value }) : builder;
});

export const parseRootRdmaFrame = jsonParser((value: unknown): ParseResult<RootRdmaFrame> => {
  const record = recordAt(value, "$");
  if (!record.ok) return record;
  const { status, secret, ports, reason, transferMs, buildMs } = record.value;
  if (status === "connect") {
    const extra = onlyFields(record.value, ["status", "ports", "secret"], "$");
    if (extra) return extra;
    const parsedPorts = listAt(ports, "$.ports", (port, path) => numberAt(port, path, { integer: true, minimum: 1, maximum: 65535 }), maxRootRdmaLinks);
    if (!parsedPorts.ok) return parsedPorts;
    const parsedSecret = sha256At(secret, "$.secret");
    return parsedSecret.ok ? ok({ status, ports: parsedPorts.value, secret: parsedSecret.value }) : parsedSecret;
  }
  if (status === "ready") {
    const extra = onlyFields(record.value, ["status", "transferMs", "buildMs"], "$");
    if (extra) return extra;
    const transfer = numberAt(transferMs, "$.transferMs", { minimum: 0 });
    if (!transfer.ok) return transfer;
    const build = numberAt(buildMs, "$.buildMs", { integer: true, minimum: 0 });
    return build.ok ? ok({ status, transferMs: transfer.value, buildMs: build.value }) : build;
  }
  if (status === "fallback") return onlyFields(record.value, ["status"], "$") ?? ok({ status });
  if (status === "failed") {
    const extra = onlyFields(record.value, ["status", "reason"], "$");
    if (extra) return extra;
    const message = stringAt(reason, "$.reason");
    return message.ok ? ok({ status, reason: message.value }) : message;
  }
  return fail("$.status", "invalid-value", "Unknown root RDMA status.");
});

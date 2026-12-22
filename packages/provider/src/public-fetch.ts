import { lookup as resolveName } from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";

/** What a job may not make its provider contact: private, loopback, link-local, tailnet and reserved addresses. */
const reserved = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3]] as const) reserved.addSubnet(network, prefix, "ipv4");
// Teredo and 6to4 carry an IPv4 address inside, and 2001:db8::/32 is for documentation.
for (const [network, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) reserved.addSubnet(network, prefix, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

/** Whether an address is on the public internet and not on a network this host is attached to. */
export function isPublicAddress(address: string, interfaces = networkInterfaces()) {
  const family = isIP(address) === 4 ? "ipv4" : isIP(address) === 6 ? "ipv6" : undefined;
  if (!family || reserved.check(address, family) || family === "ipv6" && !globalIpv6.check(address, family)) return false;
  // Machines at home can have global IPv6 addresses of their own.
  const attached = new BlockList();
  for (const { cidr, family: kind } of Object.values(interfaces).flatMap(entries => entries ?? [])) {
    const [network, prefix] = cidr?.split("/") ?? [];
    if (network && Number(prefix) > 0) attached.addSubnet(network, Number(prefix), kind === "IPv4" ? "ipv4" : "ipv6");
  }
  return !attached.check(address, family);
}

const refusal = (host: string) => new Error(`${host} is not a public address, and jobs may use public registries only`);

type Resolve = (host: string, options: LookupOptions & { all: true }, done: (error: Error | null, addresses: LookupAddress[]) => void) => void;

/** Resolves a name for one connection. What it returns is what the socket connects to, so a later answer cannot slip in. */
export function publicLookup(resolve: Resolve = resolveName) {
  return (host: string, options: LookupOptions, done: (error: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    resolve(host, { ...options, all: true }, (error, addresses) => {
      if (error) return done(error, []);
      const first = addresses[0];
      if (!first || !addresses.every(({ address }) => isPublicAddress(address))) return done(refusal(host), []);
      if (options.all) done(null, addresses);
      else done(null, first.address, first.family);
    });
  };
}

/** `fetch` for a public HTTPS address. It follows no redirect and uses no proxy. */
export const fetchThrough = (agent: Agent, lookup: ReturnType<typeof publicLookup>): typeof globalThis.fetch => async (input, { headers, signal } = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:") throw new Error("Only HTTPS is allowed");
  // Node connects to a literal address without a lookup.
  if (isIP(host) && !isPublicAddress(host)) throw refusal(host);
  const invalid = (status?: number) => new Error(`${host} answered with the invalid status ${status}`);
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { agent, lookup, headers: Object.fromEntries(new Headers(headers)), ...(signal && { signal }) }, incoming => {
      // An error thrown here reaches no caller. It would end the provider, and the server chooses the status and headers.
      try {
        const status = incoming.statusCode ?? 502, reply = new Headers();
        if (status < 200 || status > 599) throw invalid(status);
        for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) reply.set(name, String(value));
        const empty = [204, 205, 304].includes(status);
        const response = new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream, { status, headers: reply });
        if (empty) incoming.resume();
        resolve(response);
      } catch (error) {
        reject(error);
        incoming.destroy();
      }
    });
    // Without a listener, Node drops the connection of an answer 101 and says nothing.
    outgoing.once("upgrade", (incoming, socket) => {
      socket.destroy();
      reject(invalid(incoming.statusCode));
    });
    outgoing.once("error", reject).end();
  });
};

export const publicFetch = fetchThrough(new Agent({ keepAlive: true, maxSockets: 3 }), publicLookup());

import { createSocket } from "node:dgram";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";

const group = "239.255.76.91";
const request = Buffer.alloc(1024);
request.write("fabric-discover-v1");
const port = 47691;

export async function announceProvider(address: ProviderAddress, network?: string) {
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  try {
    socket.bind(port);
    await once(socket, "listening");
  } catch (error) {
    socket.close();
    throw error;
  }
  socket.on("error", () => {});
  let multicast = true;
  try { socket.addMembership(group, network); }
  catch { multicast = false; }
  const reply = Buffer.from(JSON.stringify({ id: address.id, url: address.url }));
  socket.on("message", (message, from) => {
    if (message.equals(request)) socket.send(reply, from.port, from.address, () => {});
  });
  return { multicast, close: () => socket.close() };
}

export async function browseProviders(network?: string, peers?: ReadonlySet<string>) {
  const socket = createSocket("udp4");
  const candidates = new Map<string, ProviderAddress>();
  try {
    socket.bind(0);
    await once(socket, "listening");
    socket.on("error", () => {});
    if (network && !peers) socket.setMulticastInterface(network);
    socket.setMulticastTTL(1);
    socket.on("message", (message, from) => {
      if (message.length > 1024 || candidates.size >= 256) return;
      try {
        const candidate = membershipWire.address(message);
        if (peers) {
          if (!peers.has(from.address) || from.port !== port) return;
          const url = new URL(candidate.url);
          url.hostname = from.address;
          candidates.set(url.origin, { id: candidate.id, url: url.origin });
        } else candidates.set(candidate.url, candidate);
      } catch { /* The network can send arbitrary datagrams. */ }
    });
    if (peers) {
      for (const ip of peers) socket.send(request, port, ip, () => {});
    } else await new Promise<void>((resolve, reject) => socket.send(request, port, group, error => error ? reject(error) : resolve()));
    await delay(250);
    return [...candidates.values()];
  } finally {
    socket.close();
  }
}

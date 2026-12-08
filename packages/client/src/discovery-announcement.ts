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
    socket.addMembership(group, network);
  } catch (error) {
    socket.close();
    throw error;
  }
  socket.on("error", () => {});
  const reply = Buffer.from(JSON.stringify({ id: address.id, url: address.url }));
  socket.on("message", (message, from) => {
    if (message.equals(request)) socket.send(reply, from.port, from.address, () => {});
  });
  return () => socket.close();
}

export async function browseProviders(network?: string) {
  const socket = createSocket("udp4");
  const candidates = new Map<string, ProviderAddress>();
  try {
    socket.bind(0);
    await once(socket, "listening");
    socket.on("error", () => {});
    if (network) socket.setMulticastInterface(network);
    socket.setMulticastTTL(1);
    socket.on("message", message => {
      if (message.length > 1024 || candidates.size >= 256) return;
      try {
        const candidate = membershipWire.address(message);
        candidates.set(candidate.url, candidate);
      } catch { /* The network can send arbitrary datagrams. */ }
    });
    await new Promise<void>((resolve, reject) => socket.send(request, port, group, error => error ? reject(error) : resolve()));
    await delay(250);
    return [...candidates.values()];
  } finally {
    socket.close();
  }
}

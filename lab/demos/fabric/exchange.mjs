import { createInterface } from "node:readline";

// RDMA queue coordinates leave as FABRIC-RDMA lines on stdout and arrive as
// JSON lines on stdin. lab/scripts/fabric-launch.mjs relays them between hosts.
export function stdioExchange() {
  const arrived = new Map();
  const waiting = new Map();
  createInterface({ input: process.stdin }).on("line", line => {
    const { channel, coordinates } = JSON.parse(line);
    if (waiting.has(channel)) {
      waiting.get(channel)(coordinates);
      waiting.delete(channel);
    } else arrived.set(channel, coordinates);
  });
  return (channel, coordinates) => {
    process.stdout.write(`FABRIC-RDMA ${JSON.stringify({ channel, coordinates })}\n`);
    return arrived.has(channel) ? arrived.get(channel) : new Promise(resolve => waiting.set(channel, resolve));
  };
}

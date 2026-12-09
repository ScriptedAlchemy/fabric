import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, isIPv4 } from "node:net";
import type { Socket } from "node:net";
import { connect as connectTls, createServer as createTlsServer } from "node:tls";
import { tlsPeerId } from "@fabric/contract/membership-tls";
import { bytesPerMiB } from "@fabric/bench/speed";
import { providerIdentity } from "@fabric/provider/provider-identity";

const streamStop = 2;
const streamBudgetMs = 20_000;

/**
 * Whether a received stream is whole. It is either the full size, or a whole number of 1 MiB chunks the sender
 * stopped after when the receiver's time was spent. Anything else was cut short.
 */
export function wholeStream(received: number, bytes: number) {
  return received === bytes || (received > 0 && received < bytes && received % bytesPerMiB === 0);
}

export async function serveSpeedSocket(options: { local: string; peer: string; tls: boolean; bytes: number },
  signal: AbortSignal, ready: (value: { port: number; secret: string }) => void) {
  const { local, peer, tls, bytes } = options;
  if (!isIPv4(local) || !isIPv4(peer)) throw new Error("The socket benchmark needs IPv4 link addresses");
  const secret = randomBytes(32);
  const identity = tls ? await providerIdentity() : undefined;
  const server = identity ? createTlsServer({ ...identity, minVersion: "TLSv1.3", handshakeTimeout: 4000 }) : createServer();
  const sockets = new Set<Socket>();
  const served = Promise.withResolvers<void>();
  const chunk = Buffer.allocUnsafe(bytesPerMiB);
  randomBytes(64 * 1024).copy(chunk);
  chunk.fill(0, 64 * 1024);
  let claimed = false;
  function connection(socket: Socket) {
    socket.setNoDelay();
    socket.on("error", () => {});
    if (socket.remoteAddress !== peer || claimed) { socket.destroy(); return; }
    let auth = Buffer.alloc(0);
    socket.setTimeout(4000, () => socket.destroy());
    socket.on("data", authenticate);
    function authenticate(data: Buffer) {
      const needed = secret.length - auth.length;
      auth = Buffer.concat([auth, data.subarray(0, needed)]);
      if (auth.length !== secret.length) return;
      socket.off("data", authenticate);
      if (data.length !== needed || !timingSafeEqual(auth, secret) || claimed) { socket.destroy(); return; }
      claimed = true;
      socket.setTimeout(0);
      const send = async () => {
        try {
          socket.write(Buffer.of(1));
          const [request] = await once(socket, "data", { signal });
          if (!Buffer.isBuffer(request) || request[0] !== 1) throw new Error("Missing stream request");
          // The receiver sends a stop byte when its time is spent, and the stream then ends on a whole chunk.
          // A stop can arrive in the same chunk as the request.
          let stopped = request.subarray(1).includes(streamStop);
          socket.on("data", (data: Buffer) => { if (data.includes(streamStop)) stopped = true; });
          // A stream carries at least one chunk, so a stop that came with the request still yields a rate.
          for (let sent = 0; sent < bytes && (sent === 0 || !stopped); sent += chunk.length) {
            signal.throwIfAborted();
            if (!socket.write(chunk.subarray(0, Math.min(chunk.length, bytes - sent)))) await once(socket, "drain", { signal });
          }
          socket.end();
          served.resolve();
        } catch (error) { served.reject(error); }
      };
      socket.once("close", () => served.reject(new Error("Speed stream peer disconnected")));
      void send();
    }
  }
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on(identity ? "secureConnection" : "connection", connection);
  const stop = () => served.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  void served.promise.catch(() => {});
  const closed = once(server, "close");
  void closed.catch(() => {});
  try {
    server.listen(0, local);
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing speed stream port");
    ready({ port: address.port, secret: secret.toString("hex") });
    await served.promise;
    await Promise.allSettled([...sockets].map(socket => socket.destroyed ? undefined : once(socket, "close", { signal })));
  } finally {
    signal.removeEventListener("abort", stop);
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  }
}

export async function receiveSpeedSocket(options: {
  port: number; local: string; peer: string; pin?: string; secret: string; bytes: number; budgetMs?: number;
}, signal: AbortSignal) {
  // A stream stops at its size or after about 20 seconds, so a slow link gives a lower rate over fewer bytes and not
  // a failed row. On 2026-12-08 a 2 GiB stream over a Wi-Fi pair ran out the worker's 120 seconds and failed.
  const { peer, local, port, pin, secret, bytes, budgetMs = streamBudgetMs } = options;
  if (!isIPv4(peer) || !isIPv4(local)) throw new Error("The socket benchmark needs IPv4 link addresses");
  const target = { host: peer, port, localAddress: local };
  const tls = pin === undefined ? undefined : connectTls({ ...target, minVersion: "TLSv1.3", rejectUnauthorized: false });
  const socket = tls ?? connect(target);
  socket.setNoDelay();
  const stop = () => socket.destroy();
  let budget: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", stop, { once: true });
  try {
    await once(socket, tls ? "secureConnect" : "connect", { signal });
    if (tls && tlsPeerId(tls) !== pin) throw new Error("Speed socket TLS pin mismatch");
    const acknowledged = once(socket, "data", { signal });
    socket.write(Buffer.from(secret, "hex"));
    const [ack] = await acknowledged;
    if (!Buffer.isBuffer(ack) || ack.length !== 1 || ack[0] !== 1) throw new Error("Speed stream authorization failed");
    const start = performance.now();
    socket.write(Buffer.of(1));
    budget = setTimeout(() => { if (!socket.destroyed) socket.write(Buffer.of(streamStop)); }, budgetMs);
    let received = 0;
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      received += chunk.length;
      if (received > bytes) throw new Error("Speed stream exceeded its negotiated size");
    }
    const ms = performance.now() - start;
    signal.throwIfAborted();
    if (!wholeStream(received, bytes)) throw new Error(`Short speed stream: received ${received} of ${bytes} bytes`);
    return { bytes: received, ms };
  } finally {
    clearTimeout(budget);
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}

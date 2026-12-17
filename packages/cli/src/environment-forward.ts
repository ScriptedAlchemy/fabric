import { addAbortListener, once } from "node:events";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { decodeJsonText } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { UsageError } from "./usage.ts";

export type PortForward = { local: number; guest: number };

export function parseForward(value: string): PortForward {
  const match = /^([0-9]+)(?::([0-9]+))?$/.exec(value);
  const local = Number(match?.[1]), guest = Number(match?.[2] ?? match?.[1]);
  if (!uint(local, 65535) || !uint(guest, 65535) || match?.[0] !== value) {
    throw new UsageError("--forward needs PORT or LOCAL:GUEST with ports from 1 to 65535.");
  }
  return { local, guest };
}

const Open = 6, Data = 7, Fin = 8, Reset = 9, Credit = 10, Ports = 11, OpenAuto = 12;
const windowSize = 65536;
const maxData = 32768;
const maxConnections = 64;
const prefix = Buffer.from('\x1e{"forward":');
const newline = 0x0a;

function uint(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

function frame(kind: number, id: number, data?: Buffer | number) {
  const opens = kind === Open || kind === OpenAuto;
  const size = typeof data === "number" ? (opens ? 2 : 4) : data?.length ?? 0;
  const out = Buffer.allocUnsafe(9 + size);
  out[0] = kind;
  out.writeUInt32BE(4 + size, 1);
  out.writeUInt32BE(id, 5);
  if (typeof data === "number") {
    if (opens) out.writeUInt16BE(data, 9);
    else out.writeUInt32BE(data, 9);
  } else if (data) out.set(data, 9);
  return out;
}

type Listener = {
  guest: number;
  kind: typeof Open | typeof OpenAuto;
  server: Server;
  stop: AbortController;
  closing?: Promise<void>;
};

type Connection = {
  id: number;
  socket: Socket;
  listener: Listener;
  opened: boolean;
  sending: boolean;
  sendCredit: number;
  receiveCredit: number;
  consumed: number;
  localEof: boolean;
  sentFin: boolean;
  receivedFin: boolean;
  reset: boolean;
  closed: boolean;
};

export async function shellForward(forwards: readonly PortForward[], send: (out: Buffer) => void | Promise<void>, signal: AbortSignal,
  onAutoForward?: (guest: number, local?: number) => void) {
  signal.throwIfAborted();
  const listeners = new Set<Listener>();
  const auto = new Map<number, Listener>();
  const manual = new Set(forwards.map(({ guest }) => guest));
  const connections = new Map<number, Connection>();
  let lastId = 0;
  let delivery = Promise.resolve();
  let closing: Promise<void> | undefined;
  let ready = false;
  const abort = addAbortListener(signal, () => { void close(); });

  function listener(guest: number, kind: Listener["kind"]): Listener {
    const server = createServer({ allowHalfOpen: true }, socket => accept(socket, owner));
    const owner: Listener = { guest, kind, server, stop: new AbortController() };
    listeners.add(owner);
    return owner;
  }

  async function listen(owner: Listener, port: number) {
    const listening = once(owner.server, "listening", { signal: owner.stop.signal });
    owner.server.listen({ host: "127.0.0.1", port, exclusive: true });
    await listening;
    owner.stop.signal.throwIfAborted();
  }

  function retire(owner: Listener) {
    if (owner.closing) return owner.closing;
    owner.stop.abort();
    owner.closing = new Promise<void>(resolve => owner.server.close(() => {
      listeners.delete(owner);
      resolve();
    }));
    for (const connection of connections.values()) {
      if (connection.listener === owner) connection.socket.destroy();
    }
    return owner.closing;
  }

  function close() {
    if (closing) return closing;
    abort[Symbol.dispose]();
    closing = Promise.all(Array.from(listeners, retire)).then(() => {});
    connections.clear();
    for (const guest of auto.keys()) onAutoForward?.(guest);
    auto.clear();
    return closing;
  }

  async function openAuto(owner: Listener) {
    try {
      try { await listen(owner, owner.guest); }
      catch (error) {
        owner.stop.signal.throwIfAborted();
        if (!isRecord(error) || error.code !== "EADDRINUSE") throw error;
        await listen(owner, 0);
      }
    } catch {
      if (auto.get(owner.guest) === owner) auto.delete(owner.guest);
      await retire(owner);
      return;
    }
    const address = owner.server.address();
    if (address && typeof address !== "string") onAutoForward?.(owner.guest, address.port);
  }

  function updatePorts(ports: unknown) {
    if (!onAutoForward || !Array.isArray(ports) || ports.length > 32) return;
    const wanted = new Set<number>();
    let previous = 1023;
    for (const port of ports) {
      if (!uint(port, 65535) || port <= previous) return;
      previous = port;
      if (!manual.has(port)) wanted.add(port);
    }
    for (const [guest, owner] of auto) {
      if (wanted.has(guest)) continue;
      auto.delete(guest);
      void retire(owner);
      onAutoForward(guest);
    }
    for (const guest of wanted) {
      if (auto.has(guest)) continue;
      const owner = listener(guest, OpenAuto);
      auto.set(guest, owner);
      void openAuto(owner);
    }
  }

  function next(connection: Connection) {
    const { id, socket } = connection;
    if (connection.closed) {
      if (!connection.opened || connection.reset) return;
      if (connection.localEof && connection.receivedFin) {
        if (connection.sentFin) return;
        connection.sentFin = true;
        return frame(Fin, id);
      }
      connection.reset = true;
      return frame(Reset, id);
    }
    if (socket.destroyed) return;
    if (!connection.opened) {
      connection.opened = true;
      return frame(connection.listener.kind, id, connection.listener.guest);
    }
    if (connection.consumed) {
      const credit = connection.consumed;
      connection.consumed = 0;
      connection.receiveCredit += credit;
      return frame(Credit, id, credit);
    }
    const size = Math.min(socket.readableLength, connection.sendCredit, maxData);
    if (size) {
      const bytes: Buffer | null = socket.read(size);
      if (bytes) {
        connection.sendCredit -= bytes.length;
        return frame(Data, id, bytes);
      }
    }
    if (connection.localEof && !connection.sentFin) {
      connection.sentFin = true;
      return frame(Fin, id);
    }
  }

  function pump(connection: Connection) {
    if (closing || connection.sending) return;
    const out = next(connection);
    if (!out) {
      if (connection.closed) connections.delete(connection.id);
      return;
    }
    connection.sending = true;
    // Keep at most one queued frame per socket, including a socket waiting to send its final frame.
    const sent = delivery.then(() => {
      if (closing) return;
      if (connection.listener.closing && out[0] !== Reset && out[0] !== Fin) {
        if (out[0] === OpenAuto) connection.opened = false;
        return;
      }
      return send(out);
    });
    delivery = sent.catch(() => { void close(); });
    void sent.then(() => { connection.sending = false; pump(connection); }, () => {});
  }

  function accept(socket: Socket, listener: Listener) {
    if (!ready || closing || listener.closing || connections.size >= maxConnections || lastId === 0xffffffff) {
      socket.destroy();
      return;
    }
    const connection: Connection = { id: ++lastId, socket, listener, opened: false, sending: false,
      sendCredit: windowSize, receiveCredit: windowSize, consumed: 0, localEof: false, sentFin: false,
      receivedFin: false, reset: false, closed: false };
    connections.set(connection.id, connection);
    socket.on("error", () => { /* The close handler resets this stream. */ });
    socket.on("readable", () => pump(connection));
    socket.once("end", () => { connection.localEof = true; pump(connection); });
    socket.once("close", () => { connection.closed = true; pump(connection); });
    pump(connection);
  }

  function receive(line: Buffer) {
    const decoded = decodeJsonText(line.toString());
    if (!decoded.ok) return;
    const value = decoded.value;
    if (!isRecord(value)) return;
    const fields = Object.keys(value).length;
    if (value.forward === 0 && value.kind === Ports && fields === 3) {
      updatePorts(value.ports);
      return;
    }
    if (!uint(value.forward, lastId)) return;
    const connection = connections.get(value.forward);
    if (!connection || connection.socket.destroyed) return;
    const { socket } = connection;
    if (value.kind === Credit && fields === 3 && uint(value.credit, windowSize - connection.sendCredit)) {
      connection.sendCredit += value.credit;
      pump(connection);
      return;
    }
    if (value.kind === Reset && fields === 2) {
      connection.reset = true;
      socket.resetAndDestroy();
      return;
    }
    if (!connection.receivedFin) {
      if (value.kind === Fin && fields === 2) {
        connection.receivedFin = true;
        socket.end();
        return;
      }
      if (value.kind === Data && fields === 3 && typeof value.data === "string") {
        const data = Buffer.from(value.data, "base64");
        if (uint(data.length, Math.min(maxData, connection.receiveCredit)) && data.toString("base64") === value.data) {
          connection.receiveCredit -= data.length;
          socket.write(data, error => {
            if (error || socket.destroyed) return;
            connection.consumed += data.length;
            pump(connection);
          });
          return;
        }
      }
    }
    socket.resetAndDestroy();
  }

  let matched = 0;
  let line: Buffer | undefined;
  let length = 0;
  function stderr(bytes: Uint8Array) {
    const plain: Uint8Array[] = [];
    let at = 0;
    while (at < bytes.length) {
      if (line) {
        const end = bytes.indexOf(newline, at);
        const part = bytes.subarray(at, end < 0 ? bytes.length : end);
        if (length + part.length <= line.length) line.set(part, length);
        length = Math.min(line.length + 1, length + part.length);
        if (end < 0) break;
        if (!closing && length <= line.length) receive(line.subarray(0, length));
        line = undefined;
        at = end + 1;
      } else if (matched) {
        if (bytes[at] !== prefix[matched]) {
          plain.push(prefix.subarray(0, matched));
          matched = 0;
        } else {
          at++;
          if (++matched === prefix.length) {
            matched = 0;
            line = Buffer.allocUnsafe(windowSize);
            line.set(prefix.subarray(1));
            length = prefix.length - 1;
          }
        }
      } else {
        const start = bytes.indexOf(prefix[0]!, at);
        const end = start < 0 ? bytes.length : start;
        if (end > at) plain.push(bytes.subarray(at, end));
        if (start < 0) break;
        matched = 1;
        at = start + 1;
      }
    }
    return plain.length === 1 ? plain[0]! : Buffer.concat(plain);
  }

  for (const { local, guest } of forwards) {
    const owner = listener(guest, Open);
    try {
      await listen(owner, local);
    } catch (error) {
      await close();
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        isRecord(error) && error.code === "EADDRINUSE" ? `Cannot forward 127.0.0.1:${local} to guest port ${guest}. The local port is already in use.`
          : `Cannot forward 127.0.0.1:${local} to guest port ${guest} (${message}).`,
        { cause: error },
      );
    }
  }
  signal.throwIfAborted();
  ready = true;
  return { stderr, remainder: () => prefix.subarray(0, matched), close };
}

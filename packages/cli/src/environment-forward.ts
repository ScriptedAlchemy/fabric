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

const Open = 6, Data = 7, Fin = 8, Reset = 9, Credit = 10;
const windowSize = 65536;
const maxData = 32768;
const maxConnections = 64;
const prefix = Buffer.from('\x1e{"forward":');
const newline = 0x0a;

function uint(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

function frame(kind: number, id: number, data?: Buffer | number) {
  const size = typeof data === "number" ? (kind === Open ? 2 : 4) : data?.length ?? 0;
  const out = Buffer.allocUnsafe(9 + size);
  out[0] = kind;
  out.writeUInt32BE(4 + size, 1);
  out.writeUInt32BE(id, 5);
  if (typeof data === "number") {
    if (kind === Open) out.writeUInt16BE(data, 9);
    else out.writeUInt32BE(data, 9);
  } else if (data) out.set(data, 9);
  return out;
}

type Connection = {
  id: number;
  socket: Socket;
  guest: number;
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

export async function shellForward(forwards: readonly PortForward[], send: (out: Buffer) => void | Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  const servers: Server[] = [];
  const connections = new Map<number, Connection>();
  let lastId = 0;
  let delivery = Promise.resolve();
  let closing: Promise<void> | undefined;
  let ready = false;
  const abort = addAbortListener(signal, () => { void close(); });

  function close() {
    if (closing) return closing;
    abort[Symbol.dispose]();
    closing = Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve())))).then(() => {});
    for (const connection of connections.values()) connection.socket.destroy();
    connections.clear();
    return closing;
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
      return frame(Open, id, connection.guest);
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
    const sent = delivery.then(() => { if (!closing) return send(out); });
    delivery = sent.catch(() => { void close(); });
    void sent.then(() => { connection.sending = false; pump(connection); }, () => {});
  }

  function accept(socket: Socket, guest: number) {
    if (!ready || closing || connections.size >= maxConnections || lastId === 0xffffffff) {
      socket.destroy();
      return;
    }
    const connection: Connection = { id: ++lastId, socket, guest, opened: false, sending: false,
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
    if (!isRecord(value) || !uint(value.forward, lastId)) return;
    const connection = connections.get(value.forward);
    if (!connection || connection.socket.destroyed) return;
    const { socket } = connection;
    const fields = Object.keys(value).length;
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
    const server = createServer({ allowHalfOpen: true }, socket => accept(socket, guest));
    servers.push(server);
    try {
      const listening = once(server, "listening", { signal });
      server.listen({ host: "127.0.0.1", port: local, exclusive: true });
      await listening;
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

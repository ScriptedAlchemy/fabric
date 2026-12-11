import { once } from "node:events";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import type { Fs } from "./filesystem.ts";
import { serve9p } from "../vendor/9p.mjs";

/**
 * Reply bytes not yet written to the guest past which a request waits before it reaches the backend. The server
 * retains each of its 16 request slots until its reply is written. This byte gate pauses backend work sooner;
 * requests already running and the server's one control reply may still add bytes to the backlog.
 */
const replyBacklogBytes = 1 << 20;

const connectionClosed = () => Object.assign(new Error("The mount's guest connection closed"), { code: "ECONNRESET" });

/** Serve `fs` to one guest mount. The returned close settles once the backend's own close has, with its failure. */
export function serveNativeMount(socket: Duplex, fs: Fs, readOnly: boolean, log?: (message: string) => void) {
  const close = () => { socket.destroy(); };
  const closed = once(socket, "close").then(() => "closed" as const, () => "reset" as const);
  let backlog = 0;
  const waiting = new Set<() => void>();
  const resume = () => {
    if (backlog > replyBacklogBytes && !socket.destroyed) return;
    for (const wake of waiting) wake();
    waiting.clear();
  };
  socket.once("close", resume);
  const writable = new WritableStream<Uint8Array | string>({
    write: chunk => new Promise<void>((resolve, reject) => {
      socket.write(chunk, error => {
        backlog -= Buffer.byteLength(chunk);
        resume();
        if (error) reject(error);
        else resolve();
      });
    }),
    close: () => { socket.end(); },
    abort: close,
  }, { size(chunk) { const bytes = Buffer.byteLength(chunk); backlog += bytes; return bytes; } });
  async function room() {
    if (backlog > replyBacklogBytes && !socket.destroyed) await new Promise<void>(wake => waiting.add(wake));
    if (socket.destroyed) throw connectionClosed();
  }
  // The server closes the backend in the background when the export goes and only logs a failure.
  const backendClosed = Promise.withResolvers<void>();
  const closeBackend = () => {
    const closing = Promise.resolve().then(() => fs.close?.());
    backendClosed.resolve(closing);
    return closing;
  };
  // Every backend call but a close waits for room. Files the backend opens are wrapped the same way.
  const gated = <T extends object>(target: T, file: boolean): T => new Proxy(target, {
    get(object, key) {
      if (key === "close" && !file) return closeBackend;
      const value: unknown = Reflect.get(object, key);
      if (typeof value !== "function") return value;
      if (key === "close") return value.bind(object);
      return async (...args: unknown[]) => {
        await room();
        const result: unknown = await value.apply(object, args);
        if ((key === "open" || key === "create") && typeof result === "object" && result) return gated(result, true);
        // An open with attributes answers its file beside them.
        if (key === "openAttr" && typeof result === "object" && result && "file" in result && typeof result.file === "object" && result.file) {
          return { ...result, file: gated(result.file, true) };
        }
        return result;
      };
    },
  });
  const server = serve9p({
    listen(_port, accept) {
      queueMicrotask(() => accept({ readable: Readable.toWeb(socket), writable, closed, close, reset: close }));
      return { close };
    },
  }, log);
  const mount = server.add(gated(fs, false), { readOnly });
  return async () => {
    server.close();
    try { await backendClosed.promise; }
    finally { if (log) log(`9p totals ${JSON.stringify(mount.stats)}`); }
  };
}

import { once } from "node:events";
import { Duplex } from "node:stream";
import type { Fs } from "./filesystem.ts";
import { serve9p } from "../vendor/9p.mjs";

/** Serve `fs` to one guest mount. The returned close settles once the backend's own close has, with its failure. */
export function serveNativeMount(socket: Duplex, fs: Fs, readOnly: boolean, log?: (message: string) => void) {
  const { readable, writable } = Duplex.toWeb(socket);
  const close = () => { socket.destroy(); };
  const closed = once(socket, "close").then(() => "closed" as const, () => "reset" as const);
  // The server closes the backend in the background when the export goes and only logs a failure.
  const backendClosed = Promise.withResolvers<void>();
  const closeBackend = () => {
    const closing = Promise.resolve().then(() => fs.close?.());
    backendClosed.resolve(closing);
    return closing;
  };
  const backend = new Proxy(fs, {
    get(target, key) {
      if (key === "close") return closeBackend;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const server = serve9p({
    listen(_port, accept) {
      queueMicrotask(() => accept({ readable, writable, closed, close, reset: close }));
      return { close };
    },
  }, log);
  const mount = server.add(backend, { readOnly });
  return async () => {
    server.close();
    try { await backendClosed.promise; }
    finally { if (log) log(`9p totals ${JSON.stringify(mount.stats)}`); }
  };
}

import { once } from "node:events";
import { Duplex } from "node:stream";
import type { Fs } from "./filesystem.ts";
import { serve9p } from "../vendor/9p.mjs";

export function serveNativeMount(socket: Duplex, fs: Fs, readOnly: boolean, log?: (message: string) => void) {
  const { readable, writable } = Duplex.toWeb(socket);
  const close = () => { socket.destroy(); };
  const closed = once(socket, "close").then(() => "closed" as const, () => "reset" as const);
  const server = serve9p({
    listen(_port, accept) {
      queueMicrotask(() => accept({ readable, writable, closed, close, reset: close }));
      return { close };
    },
  }, log);
  const mount = server.add(fs, { readOnly });
  return () => {
    server.close();
    if (log) log(`9p totals ${JSON.stringify(mount.stats)}`);
  };
}

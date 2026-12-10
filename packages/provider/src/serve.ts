import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".ts": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

interface ServeOptions {
  port?: number;
  onAsset?: (pathname: string) => void;
  /** Answers requests under /api/. Without it they get 404. */
  api?: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
}

export async function serve(directory: string, { port = 0, onAsset = () => {}, api }: ServeOptions = {}) {
  const root = resolve(directory);
  const server = createServer(async (request, response) => {
    let pathname: string;
    try {
      pathname = new URL(String(request.url), "http://localhost").pathname;
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (pathname.startsWith("/api/")) {
      if (api) await api(request, response);
      else response.writeHead(404).end();
      return;
    }
    if (pathname === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }

    try {
      // span/ holds the agent a span's members run, which the Node remote's span expose loads beside itself.
      const relative = pathname.startsWith("/node/") || pathname.startsWith("/web/") || pathname.startsWith("/span/")
        ? pathname.slice(1)
        : `client${pathname === "/" ? "/index.html" : pathname}`;
      const path = resolve(root, decodeURIComponent(relative));
      if (!path.startsWith(root + sep)) {
        response.writeHead(404).end();
        return;
      }

      // A packed CLI ships each kernel once, in node/, which the web remote shares byte for byte.
      const file = await open(path, "r").catch(error => {
        if (error?.code !== "ENOENT" || !/^web\/[^/]+\.wasm(?:\.gz)?$/.test(relative)) throw error;
        return open(resolve(root, "node", relative.slice("web/".length)), "r");
      });
      try {
        const info = await file.stat();
        if (!info.isFile()) {
          response.writeHead(404).end();
          return;
        }
        onAsset(pathname);
        response.writeHead(200, {
          "Content-Type": contentTypes[extname(path)] ?? "application/octet-stream",
          "Content-Length": info.size,
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "cross-origin",
        });
        if (request.method === "HEAD") response.end();
        else await pipeline(file.createReadStream({ autoClose: false }), response);
      } finally {
        await file.close();
      }
    } catch {
      if (!response.headersSent && !response.destroyed) response.writeHead(404).end();
      else response.destroy();
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The asset server needs a TCP address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())),
  };
}

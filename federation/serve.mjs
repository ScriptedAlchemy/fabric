import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

export async function serve(directory, { port = 0, onAsset = () => {} } = {}) {
  const root = resolve(directory);
  const server = createServer(async (request, response) => {
    let pathname;
    try {
      pathname = new URL(request.url, "http://localhost").pathname;
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (pathname === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }

    try {
      const relative = pathname.startsWith("/node/") || pathname.startsWith("/web/")
        ? pathname.slice(1)
        : `client${pathname === "/" ? "/index.html" : pathname}`;
      const path = resolve(root, decodeURIComponent(relative));
      if (!path.startsWith(root + sep)) {
        response.writeHead(404).end();
        return;
      }

      const file = await open(path, "r");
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
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())),
  };
}

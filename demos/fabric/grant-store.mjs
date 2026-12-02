// One-page fixture for the software-pager trial. Exits after returning the deposited page.
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";

const [address, certFile, keyFile, tokenFile] = process.argv.slice(2);
const token = (await readFile(tokenFile, "utf8")).trim();
if (token.length < 16) throw new Error("An owner-provided token is required");
const expected = Buffer.from("Bearer " + token);
let page;
const server = createServer({ cert: await readFile(certFile), key: await readFile(keyFile) }, async (req, res) => {
  const supplied = Buffer.from(req.headers.authorization ?? "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.writeHead(401).end();
  if (req.url !== "/page") return res.writeHead(404).end();
  if (req.method === "PUT" && req.headers["content-length"] === "4096" && !page) {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== 4096 || page) return res.writeHead(409).end();
      page = bytes;
      return res.writeHead(201).end();
    } catch { return res.destroy(); }
  }
  if (req.method === "GET" && page) {
    res.writeHead(200, { "content-length": page.length, "cache-control": "no-store" }).end(page);
    page = undefined;
    server.close();
    return;
  }
  res.writeHead(409).end();
});
server.listen(0, address);
await once(server, "listening");
console.log("https://" + address + ":" + server.address().port + "/page");

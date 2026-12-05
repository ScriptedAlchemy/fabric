// Compare non-RDMA fabric transports on one host with page-shaped traffic.
// The requester runs here and the responder in a worker thread.
//   node lab/demos/fabric/transport-bench.mjs [rounds]
// Each transport: 8-byte page requests answered by 64 KiB pages (request
// latency), then a 512 MiB stream of 64 KiB writes (bulk throughput).
// "tls-fabric" is the shipped fallback path: TLS-PSK plus the local relay the
// native pager reads from.
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, createServer as tlsCreateServer } from "node:tls";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const pageSize = 65536, bulkBytes = 512 * 1048576;
const tlsOptions = { ciphers: "PSK-AES256-GCM-SHA384", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };

// Responder: answer every zero 8-byte request with one page. An 8-byte unit of
// 0xff switches to counting bulk bytes. Units may arrive split or coalesced.
function respond(socket, send = data => socket.write(data)) {
  const page = Buffer.alloc(pageSize, 7);
  let partial = Buffer.alloc(0), bulk = -1;
  return chunk => {
    if (bulk < 0) {
      let data = Buffer.concat([partial, chunk]), offset = 0;
      for (; offset + 8 <= data.length; offset += 8) {
        if (data[offset] === 0xff) { bulk = data.length - offset - 8; break; }
        send(page);
      }
      partial = bulk < 0 ? data.subarray(offset) : Buffer.alloc(0);
    } else bulk += chunk.length;
    if (bulk >= bulkBytes) { send(Buffer.from("done")); bulk = -Infinity; }
  };
}

if (!isMainThread) {
  const { kind, psk, directory } = workerData;
  const port = new Promise(resolve => {
    if (kind === "ws") {
      const { WebSocketServer } = createRequire(import.meta.url)("ws");
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1", perMessageDeflate: false });
      server.on("connection", ws => {
        const handle = respond(null, data => ws.send(data));
        ws.on("message", data => handle(Buffer.isBuffer(data) ? data : Buffer.concat(data)));
      });
      server.on("listening", () => resolve(server.address().port));
      return;
    }
    const make = kind === "tcp" || kind === "unix" ? createServer
      : (options, listener) => tlsCreateServer({ ...tlsOptions, pskCallback: () => Buffer.from(psk, "base64") }, listener);
    const server = make({}, socket => {
      socket.on("error", () => {});
      socket.setNoDelay?.(true);
      socket.on("data", respond(socket));
    });
    if (kind === "unix") server.listen(join(directory, "bench"), () => resolve(join(directory, "bench")));
    else server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  parentPort.postMessage(await port);
} else {
  const rounds = Number(process.argv[2] ?? 2000);
  const results = [];
  for (const kind of ["unix", "tcp", "tls", "tls-fabric", "ws"]) {
    const directory = await mkdtemp(join(tmpdir(), "uk-bench-"));
    await chmod(directory, 0o700);
    const psk = randomBytes(32).toString("base64");
    const worker = new Worker(new URL(import.meta.url), { workerData: { kind: kind === "tls-fabric" ? "tls" : kind, psk, directory } });
    const [endpoint] = await once(worker, "message");
    let socket, write, onData, close;
    if (kind === "ws") {
      const ws = new WebSocket(`ws://127.0.0.1:${endpoint}`);
      ws.binaryType = "arraybuffer";
      await new Promise(resolve => ws.addEventListener("open", resolve, { once: true }));
      write = data => ws.send(data);
      onData = handler => ws.addEventListener("message", event => handler(Buffer.from(event.data)));
      close = () => ws.close();
    } else {
      if (kind === "unix") socket = connect(endpoint);
      else if (kind === "tcp") socket = connect(endpoint, "127.0.0.1");
      else socket = tlsConnect({ ...tlsOptions, host: "127.0.0.1", port: endpoint, checkServerIdentity: () => undefined,
        pskCallback: () => ({ identity: "bench:paging", psk: Buffer.from(psk, "base64") }) });
      await once(socket, kind.startsWith("tls") ? "secureConnect" : "connect");
      socket.on("error", () => {});
      socket.setNoDelay?.(true);
      if (kind === "tls-fabric") {
        // The same relay the pager uses: a private UNIX socket piped to TLS.
        const relay = createServer();
        const path = join(directory, "relay");
        relay.listen(path);
        await once(relay, "listening");
        const local = connect(path);
        const [[inner]] = await Promise.all([once(relay, "connection"), once(local, "connect")]);
        for (const end of [inner, local]) end.on("error", () => {});
        inner.pipe(socket).pipe(inner);
        socket = local;
      }
      write = data => socket.write(data);
      onData = handler => socket.on("data", handler);
      close = () => socket.destroy();
    }
    let received = 0, waiter;
    onData(chunk => { received += chunk.length; waiter?.(); });
    const until = bytes => new Promise(resolve => { waiter = () => { if (received >= bytes) { waiter = undefined; resolve(); } }; waiter(); });
    const request = Buffer.alloc(8);
    const latencies = [];
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      write(request);
      await until((i + 1) * pageSize);
      latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    received = 0;
    write(Buffer.alloc(8, 0xff));
    const chunk = Buffer.alloc(pageSize, 3);
    const bulkStart = performance.now();
    for (let sent = 0; sent < bulkBytes; sent += pageSize) {
      if (write(chunk) === false && socket) await once(socket, "drain");
    }
    await until(4);
    const bulkMs = performance.now() - bulkStart;
    results.push({ transport: kind, rounds, pageRttMedianUs: Math.round(latencies[rounds >> 1] * 1000),
      pageRttP99Us: Math.round(latencies[Math.floor(rounds * 0.99)] * 1000),
      pageMiBps: Math.round(pageSize * rounds / 1048576 / (latencies.reduce((s, v) => s + v, 0) / 1000)),
      bulkMiBps: Math.round(bulkBytes / 1048576 / (bulkMs / 1000)) });
    close();
    await worker.terminate();
    await rm(directory, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ host: `${process.platform}-${process.arch}`, node: process.version }));
  for (const row of results) console.log(JSON.stringify(row));
  // The WebSocket client keeps no reference we can unref; nothing else is open.
  process.exit(0);
}

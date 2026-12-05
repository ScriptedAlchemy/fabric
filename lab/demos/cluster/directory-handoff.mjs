// Compare dirty page handoffs with an earlier tree: node lab/demos/cluster/directory-handoff.mjs <git-revision>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routePages } from "../../federation/fabric/page-directory.mjs";

const rounds = Number(process.env.HANDOFF_ROUNDS ?? 1024);
const repetitions = Number(process.env.HANDOFF_REPETITIONS ?? 9);
const transport = process.env.HANDOFF_TRANSPORT ?? "unix";
assert(["unix", "tcp"].includes(transport));
const fragmentBytes = Number(process.env.HANDOFF_FRAGMENT_BYTES ?? 0);
assert(Number.isSafeInteger(rounds) && rounds > 0 && Number.isSafeInteger(repetitions) && repetitions > 0);
assert(Number.isSafeInteger(fragmentBytes) && fragmentBytes >= 0);
const hello = 0x554b4603;
const directory = await mkdtemp(join(tmpdir(), "uk-handoff-"));

function endpoint(socket) {
  const stream = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  return {
    send(op, page, data) {
      const frame = Buffer.allocUnsafe(8 + (data?.length ?? 0));
      frame.writeUInt32BE(op);
      frame.writeUInt32BE(page, 4);
      data?.copy(frame, 8);
      socket.write(frame);
    },
    async take(op, page, size = 0) {
      while (pending.length < size + 8) {
        const { value, done } = await stream.next();
        assert(!done, "page endpoint closed during transfer");
        pending = pending.length ? Buffer.concat([pending, value]) : value;
      }
      const frame = pending.subarray(0, size + 8);
      pending = pending.subarray(size + 8);
      assert.equal(frame.readUInt32BE(), op);
      assert.equal(frame.readUInt32BE(4), page);
      return frame.subarray(8);
    },
  };
}

async function measure(route, bytes, lanes) {
  const connections = [], sockets = [];
  const server = net.createServer(socket => connections.push(socket));
  const path = join(directory, "pager");
  if (transport === "tcp") server.listen(0, "127.0.0.1");
  else server.listen(path);
  await once(server, "listening");
  const controller = new AbortController();
  try {
    for (let i = 0; i < 3; i++) {
      const accepted = once(server, "connection");
      const client = transport === "tcp" ? net.connect(server.address().port, "127.0.0.1") : net.connect(path);
      sockets.push(client);
      await Promise.all([accepted, once(client, "connect")]);
    }
    for (const socket of [...sockets, ...connections]) socket.setNoDelay(true);
    if (fragmentBytes) {
      for (const socket of connections) {
        const stream = socket[Symbol.asyncIterator]();
        socket[Symbol.asyncIterator] = async function* () {
          for await (const chunk of stream) {
            for (let offset = 0; offset < chunk.length; offset += fragmentBytes) {
              yield chunk.subarray(offset, offset + fragmentBytes);
            }
          }
        };
      }
    }
    const routing = route(connections[0], connections.slice(1), controller.signal);
    routing.catch(() => sockets.forEach(socket => socket.destroy()));
    const participants = sockets.map(endpoint);
    const [root] = participants;
    let [, writer, reader] = participants;
    for (const peer of participants) {
      const layout = Buffer.alloc(24);
      layout.writeBigUInt64BE(65536n);
      layout.writeBigUInt64BE(BigInt(65536 * lanes), 8);
      layout.writeBigUInt64BE(BigInt(peer === root), 16);
      peer.send(hello, 0, layout);
    }
    await Promise.all(participants.map(peer => peer.take(hello, 0, 24)));
    const tag = bytes === 65536 ? 0 : 0x80000000;
    const data = Buffer.alloc(bytes, 27);
    if (tag) data.writeUInt32BE(bytes - 4);
    for (let page = 0; page < lanes; page++) {
      writer.send(2, page);
      await root.take(2, page);
      root.send(tag + 4, page, data);
      await writer.take(tag + 4, page, bytes);
    }
    const times = [];
    for (let round = 0; round < rounds; round++) {
      const start = performance.now();
      for (let page = 0; page < lanes; page++) reader.send(2, page);
      for (let page = 0; page < lanes; page++) {
        await writer.take(8, page);
        data.writeUInt32BE(round * lanes + page, bytes - 4);
        writer.send(tag + 11, page, data);
      }
      for (let page = 0; page < lanes; page++) {
        const received = await reader.take(tag + 4, page, bytes);
        assert.equal(received.readUInt32BE(bytes - 4), round * lanes + page);
      }
      times.push(1000 * (performance.now() - start));
      [writer, reader] = [reader, writer];
    }
    for (const peer of participants) peer.send(13, 0);
    await Promise.all(participants.map(peer => peer.take(13, 0)));
    sockets.forEach(socket => socket.end());
    await routing;
    times.sort((a, b) => a - b);
    return { meanUsPerPage: times.reduce((a, b) => a + b, 0) / (rounds * lanes), p95BatchUs: times[Math.floor(rounds * 0.95)] };
  } finally {
    controller.abort();
    for (const socket of [...sockets, ...connections]) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

try {
  const arms = [{ name: "current", route: routePages }];
  if (process.argv[2]) {
    const ref = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", process.argv[2] + "^{commit}"], { encoding: "utf8" }).trim();
    const source = execFileSync("git", ["show", ref + ":federation/fabric/page-directory.mjs"]);
    const baseline = await import("data:text/javascript;base64," + source.toString("base64"));
    arms.unshift({ name: ref, route: baseline.routePages });
  }
  for (const bytes of [65536, 2048]) {
    for (const lanes of [1, 8]) {
      for (let rep = 0; rep < repetitions; rep++) {
        for (const { name, route } of rep % 2 ? [...arms].reverse() : arms) {
          console.log(JSON.stringify({ name, bytes, lanes, rep, rounds, fragmentBytes, transport, ...await measure(route, bytes, lanes) }));
        }
      }
    }
  }
} finally { await rm(directory, { recursive: true, force: true }); }

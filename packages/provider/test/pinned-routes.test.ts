import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import type { AddressInfo, Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { TestContext } from "node:test";
import { providerIdentity } from "../src/provider-identity.ts";
import { openPinnedConnection, pinnedRequest } from "@fabric/contract/membership-tls";

const localLinks = [{ address: "127.0.0.1", prefix: 8, mbps: null }];
const link = (url: string) => ({ url, prefix: 8, mbps: null });

async function listen(t: TestContext, server: Server) {
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A provider that answers, and the ways to reach it. */
async function provider(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "fabric-pinned-routes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, cert, id } = await providerIdentity(join(directory, "identity"));
  let requests = 0;
  const url = await listen(t, createHttpsServer({ key, cert, minVersion: "TLSv1.3" }, (_request, response) => { requests++; response.end("ok"); }));
  /** A route to it that holds back each reply, as a long round trip does. */
  const slowly = (milliseconds: number) => listen(t, createServer(socket => {
    const upstream = connect(Number(new URL(url).port), "127.0.0.1");
    upstream.on("error", () => socket.destroy());
    socket.pipe(upstream);
    upstream.on("data", async data => { await delay(milliseconds); socket.write(data); });
    socket.once("close", () => upstream.destroy());
  }));
  return { id, url, slowly, requests: () => requests };
}

/** A route that takes the connection and never answers. */
async function silence(t: TestContext) {
  const gone = Promise.withResolvers<void>();
  const url = await listen(t, createServer(socket => { socket.resume(); socket.once("close", () => gone.resolve()); }));
  return { url, gone: gone.promise };
}

test("a slow route that answers wins over a main address that does not", async t => {
  const target = await provider(t);
  const main = await silence(t);
  const response = await pinnedRequest({ id: target.id, url: main.url, links: [link(await target.slowly(300))] }, "/", { localLinks });
  response.resume();
  assert.equal(response.statusCode, 200);
  assert.equal(target.requests(), 1);
  await main.gone;
});

test("a dead direct link does not keep a request from the main address", async t => {
  const target = await provider(t);
  const [first, second] = [await silence(t), await silence(t)];
  const response = await pinnedRequest({ id: target.id, url: await target.slowly(300), links: [link(first.url), link(second.url)] }, "/", { localLinks });
  response.resume();
  assert.equal(response.statusCode, 200);
  assert.equal(target.requests(), 1, "only the route that won carries the request");
  await Promise.all([first.gone, second.gone]);
});

test("a request fails once every route has, and a cancelled one closes them", async t => {
  const target = await provider(t);
  const refusing = async () => {
    const server = createServer();
    const url = await listen(t, server);
    server.close();
    await once(server, "close");
    return url;
  };
  await assert.rejects(pinnedRequest({ id: target.id, url: await refusing(), links: [link(await refusing())] }, "/", { localLinks }), { code: "ECONNREFUSED" });
  const silent = [await silence(t), await silence(t)] as const;
  const stop = new AbortController();
  const pending = pinnedRequest({ id: target.id, url: silent[0].url, links: [link(silent[1].url)] }, "/", { localLinks, signal: stop.signal });
  const rejected = assert.rejects(pending, /caller left/);
  await delay(300);
  stop.abort(new Error("caller left"));
  await rejected;
  await Promise.all(silent.map(route => route.gone));
});

test("a provider that switches protocols unasked fails the request, on a connection of its own and on a kept one", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-pinned-routes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { key, cert, id } = await providerIdentity(join(directory, "identity"));
  let closed = 0;
  const url = await listen(t, createTlsServer({ key, cert, minVersion: "TLSv1.3" }, socket => {
    socket.on("error", () => {}).once("close", () => { closed++; });
    socket.once("data", () => { socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\nhello"); });
  }));
  await assert.rejects(pinnedRequest({ id, url, links: [] }, "/", { localLinks, signal: t.signal }), /switched protocols/);
  const connection = await openPinnedConnection({ id, url, links: [] }, t.signal, { key, cert }, localLinks);
  await assert.rejects(connection.request("/", {}), /switched protocols/);
  while (closed < 2) await delay(5, undefined, { signal: t.signal });
});

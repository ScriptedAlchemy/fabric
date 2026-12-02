import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, rm } from "node:fs/promises";
import { connect, createServer, isIP } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveNative } from "./native.mjs";

export const channels = ["control", "paging"];

async function privateDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error("Fabric sockets need an owner-only directory");
  }
}

async function connectWhenReady(path, signal, child) {
  for (;;) {
    signal?.throwIfAborted();
    if (child && child.exitCode !== null) throw new Error(`RDMA bridge exited with ${child.exitCode}`);
    const info = await lstat(path).catch(() => null);
    if (info?.isSocket()) {
      const socket = connect(path);
      try {
        await once(socket, "connect");
        return socket;
      } catch (error) {
        socket.destroy();
        if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
      }
    }
    await delay(20);
  }
}

// One RDMA reliable-connected queue pair per channel. The bridge relays a
// private UNIX stream over verbs SEND/RECV. Only its queue coordinates leave
// through `exchange`. Its stdin stays open for the life of this process, so
// the bridge exits with its owner.
async function rdmaChannel(channel, { directory, device, port = 1, gidIndex = 5, peerAddress, exchange, pollUs, base, signal }) {
  const bridge = await resolveNative("rdma-link", { base });
  if (!bridge.path) throw new Error(bridge.reason);
  const path = join(directory, `${channel}.rdma`);
  await rm(path, { force: true });
  const args = ["listen", path, device, String(port), String(gidIndex), ...(pollUs ? [String(pollUs)] : [])];
  const child = spawn(bridge.path, args, { stdio: ["pipe", "pipe", "pipe"] });
  const receipt = { channel, sent: 0, received: 0, log: [] };
  const exited = once(child, "exit").then(([code]) => code);
  createInterface({ input: child.stderr }).on("line", line => {
    receipt.log.push(line);
    const match = /RDMA stream sent (\d+) received (\d+) bytes/.exec(line);
    if (match) Object.assign(receipt, { sent: Number(match[1]), received: Number(match[2]) });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    const first = await Promise.race([lines.next(), exited.then(code => { throw new Error(`RDMA bridge exited with ${code}: ${receipt.log.join(" ")}`); })]);
    const local = first.value?.trim();
    if (!/^\d+ \d+ \d \S+$/.test(local ?? "")) throw new Error("RDMA bridge did not report queue coordinates");
    const remote = String(await exchange(channel, local)).trim();
    const [qpn, psn, mtu, gid] = remote.split(" ");
    const mapped = gid?.startsWith("::ffff:") ? gid.slice(7) : gid;
    if (!(Number(qpn) > 0 && Number(qpn) < 2 ** 24 && Number(psn) >= 0 && Number(psn) < 2 ** 24 &&
        Number(mtu) >= 1 && Number(mtu) <= 5 && isIP(mapped ?? "") && (!peerAddress || mapped === peerAddress))) {
      throw new Error(`Unexpected RDMA peer coordinates for ${channel}`);
    }
    child.stdin.write(remote + "\n");
    const socket = await connectWhenReady(path, signal, child);
    return {
      socket, receipt,
      async close() {
        socket.end();
        const code = await Promise.race([exited, delay(10_000).then(() => "timeout")]);
        if (code === "timeout") child.kill();
        child.stdin.end();
        receipt.exitCode = code;
        return receipt;
      },
      exited,
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function listen(paths, signal) {
  const servers = paths.map(() => createServer({ pauseOnConnect: true }));
  try {
    const sockets = servers.map(server => once(server, "connection", { signal }).then(([socket]) => socket));
    await Promise.all(servers.map((server, i) => {
      const ready = once(server, "listening");
      server.listen(paths[i]);
      return ready;
    }));
    return await Promise.all(sockets);
  } finally {
    for (const server of servers) if (server.listening) server.close();
  }
}

/**
 * Open the two fabric streams for one host.
 *   { kind: "sockets", control, paging }      already connected streams
 *   { kind: "unix", directory }               secondary listens, primary connects
 *   { kind: "rdma", directory, device, port, gidIndex, peerAddress, exchange }
 * Returns { control, paging, close() }. close() resolves to transport receipts.
 */
export async function openPeer(role, transport, { base, signal, onListening } = {}) {
  if (transport?.kind === "sockets") {
    return { control: transport.control, paging: transport.paging, kind: "sockets", close: async () => [] };
  }
  await privateDirectory(transport?.directory ?? "");
  if (transport.kind === "unix") {
    const paths = channels.map(name => join(transport.directory, name));
    let control, paging;
    if (role === "secondary") {
      const accepted = listen(paths, signal);
      onListening?.();
      [control, paging] = await accepted;
    } else {
      [control, paging] = await Promise.all(paths.map(path => connectWhenReady(path, signal)));
    }
    return { control, paging, kind: "unix", close: async () => { control.destroy(); paging.destroy(); return []; } };
  }
  if (transport.kind === "rdma") {
    if (typeof transport.exchange !== "function") throw new TypeError("RDMA transport needs a coordinate exchange");
    const opened = [];
    try {
      for (const channel of channels) opened.push(await rdmaChannel(channel, { ...transport, base, signal }));
    } catch (error) {
      await Promise.all(opened.map(link => link.close()));
      throw error;
    }
    const [control, paging] = opened;
    return {
      control: control.socket, paging: paging.socket, kind: "rdma",
      bridges: opened.map(link => link.receipt),
      close: () => Promise.all(opened.map(link => link.close())),
    };
  }
  throw new TypeError("Expected a sockets, unix or rdma fabric transport");
}

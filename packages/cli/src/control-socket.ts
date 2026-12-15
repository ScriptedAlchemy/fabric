import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import type { RequestOptions } from "node:http";
import { connect } from "node:net";
import type { Server } from "node:net";
import { dirname, join } from "node:path";
import { httpRequest } from "@fabric/contract/membership-tls";
import { field } from "@fabric/contract/wire";

const socketName = "control.sock";
const sqliteBusy = 5;
const sqlitePrimaryResultMask = 0xff;

function sqlitePrimaryResult(code: number) {
  return code & sqlitePrimaryResultMask;
}

function socketError(path: string, address: string, error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  const message = detail.includes(address) ? detail.replace(address, () => path) : `Fabric control socket at ${path}: ${detail}`;
  return Object.assign(new Error(message, { cause: error }), { code: field(error, "code") });
}

async function openAddress(home: string) {
  const path = join(home, socketName);
  try {
    const directory = process.platform === "linux" ? await open(home, constants.O_RDONLY | constants.O_DIRECTORY) : undefined;
    return {
      path,
      address: directory ? `/proc/self/fd/${directory.fd}/${socketName}` : path,
      async [Symbol.asyncDispose]() { await directory?.close(); },
    };
  } catch (error) {
    throw socketError(path, path, error);
  }
}

type ControlRequest = Pick<RequestOptions, "method" | "path" | "headers" | "signal"> & { body?: string };

function requestOnFreshConnection(address: string, options: ControlRequest) {
  return httpRequest({ ...options, socketPath: address, agent: false });
}

export async function requestControl(home: string, options: ControlRequest) {
  options.signal?.throwIfAborted();
  await using socket = await openAddress(home);
  try {
    return await requestOnFreshConnection(socket.address, options);
  } catch (error) {
    throw socketError(socket.path, socket.address, error);
  }
}

function socketEntry(address: string) {
  const entry = lstatSync(address, { bigint: true, throwIfNoEntry: false });
  if (entry && !entry.isSocket()) throw new Error("The existing entry is not a socket");
  return entry;
}

async function lockStartup(address: string): Promise<AsyncDisposable> {
  const directory = dirname(address);
  if (process.platform === "linux") {
    const lease = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const child = spawn("flock", ["--nonblock", "--conflict-exit-code", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", lease.fd],
      });
      const [status] = await once(child, "close");
      if (status === 75) throw new Error("Another Fabric provider is starting with this FABRIC_HOME");
      if (status !== 0) throw new Error(`Could not lock the Fabric home (flock exited ${status})`);
      return lease;
    } catch (error) {
      await lease.close();
      if (field(error, "code") === "ENOENT") throw new Error("The Fabric control listener needs flock from util-linux", { cause: error });
      throw error;
    }
  }
  const { DatabaseSync } = await import("node:sqlite");
  const path = join(directory, "control-recovery.sqlite");
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("The control startup lock is not a regular file");
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return { async [Symbol.asyncDispose]() { db.close(); } };
  } catch (error) {
    db.close();
    const code = field(error, "errcode");
    if (typeof code === "number" && sqlitePrimaryResult(code) === sqliteBusy) {
      throw new Error("Another Fabric provider is starting with this FABRIC_HOME", { cause: error });
    }
    throw error;
  }
}

async function staleSocket(address: string) {
  const entry = socketEntry(address);
  if (!entry) return;
  const probe = connect(address);
  try {
    await once(probe, "connect");
    throw new Error("Another Fabric provider is running with this FABRIC_HOME");
  } catch (error) {
    const code = field(error, "code");
    if (code === "ENOENT") return;
    if (code !== "ECONNREFUSED") throw error;
  } finally {
    probe.destroy();
  }
  return entry;
}

export async function listenControl(server: Server, home: string) {
  const socket = await openAddress(home);
  const listen = async () => {
    socketEntry(socket.address);
    server.listen(socket.address);
    await once(server, "listening");
  };
  try {
    // A socket can refuse connections between bind and listen, even when its provider is alive.
    await using startup = await lockStartup(socket.address);
    try { await listen(); }
    catch (error) {
      if (field(error, "code") !== "EADDRINUSE") throw error;
      const stale = await staleSocket(socket.address);
      if (stale) {
        const current = socketEntry(socket.address);
        if (current) {
          if (current.dev !== stale.dev || current.ino !== stale.ino || current.ctimeNs !== stale.ctimeNs) {
            throw new Error("The control socket changed during startup");
          }
          unlinkSync(socket.address);
        }
      }
      await listen();
    }
    return {
      async [Symbol.asyncDispose]() {
        try { await server[Symbol.asyncDispose](); }
        finally { await socket[Symbol.asyncDispose](); }
      },
    };
  } catch (error) {
    await socket[Symbol.asyncDispose]();
    throw socketError(socket.path, socket.address, error);
  }
}

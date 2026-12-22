import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import type { RequestOptions } from "node:http";
import * as net from "node:net";
import { connect } from "node:net";
import type { Server } from "node:net";
import { dirname, join } from "node:path";
import { getSystemErrorName } from "node:util";
import { httpRequest } from "@fabric/contract/membership-tls";
import { errorMessage, field } from "@fabric/contract/wire";

const socketName = "control.sock";
const sqliteBusy = 5;
const sqlitePrimaryResultMask = 0xff;

function sqlitePrimaryResult(code: number) {
  return code & sqlitePrimaryResultMask;
}

function socketError(path: string, address: string, error: unknown) {
  const detail = errorMessage(error);
  const message = detail.includes(address) ? detail.replace(address, () => path) : `Fabric control socket at ${path}: ${detail}`;
  return Object.assign(new Error(message, { cause: error }), { code: field(error, "code") });
}

async function openAddress(home: string, name = socketName) {
  const path = join(home, name);
  try {
    const directory = process.platform === "linux" ? await open(home, constants.O_RDONLY | constants.O_DIRECTORY) : undefined;
    return {
      path,
      address: directory ? `/proc/self/fd/${directory.fd}/${name}` : path,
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

export async function requestControl(home: string, options: ControlRequest, name = socketName) {
  options.signal?.throwIfAborted();
  await using socket = await openAddress(home, name);
  try {
    return await requestOnFreshConnection(socket.address, options);
  } catch (error) {
    throw socketError(socket.path, socket.address, error);
  }
}

/** Whether a provider answers in `home`. Anything but a missing or refused socket counts as one. */
export async function providerAnswers(home: string) {
  try {
    (await requestControl(home, { method: "GET", path: "/version", signal: AbortSignal.timeout(2_000) })).resume();
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR", "ECONNREFUSED"].includes(String(field(error, "code")));
  }
}

/**
 * What `work` gives while no provider can start in `home`, or undefined without running it when one runs or starts. A
 * service holds its home from before it listens, so a socket that refuses is not enough to call it stopped.
 */
export async function whileStopped<T>(home: string, work: () => Promise<T>): Promise<T | undefined> {
  await using socket = await openAddress(home);
  try {
    await using startup = await lockStartup(socket.address);
    await staleSocket(socket.address);
    return await work();
  } catch (error) {
    if (error instanceof ProviderRunning) return undefined;
    throw error;
  }
}

function socketEntry(address: string) {
  const entry = lstatSync(address, { bigint: true, throwIfNoEntry: false });
  if (entry && !entry.isSocket()) throw new Error("The existing entry is not a socket");
  return entry;
}

class ProviderRunning extends Error {}

async function lockStartup(address: string): Promise<AsyncDisposable> {
  const directory = dirname(address);
  if (process.platform === "linux") {
    const lease = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const child = spawn("flock", ["--nonblock", "--conflict-exit-code", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", lease.fd],
      });
      const [status] = await once(child, "close");
      if (status === 75) throw new ProviderRunning("Another Fabric provider is starting with this FABRIC_HOME");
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
      throw new ProviderRunning("Another Fabric provider is starting with this FABRIC_HOME", { cause: error });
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
    throw new ProviderRunning("Another Fabric provider is running with this FABRIC_HOME");
  } catch (error) {
    const code = field(error, "code");
    if (code === "ENOENT") return;
    if (code !== "ECONNREFUSED") throw error;
  } finally {
    probe.destroy();
  }
  return entry;
}

/** Takes the control address, clearing a socket that a dead provider left there. The caller holds the startup lock. */
async function claimAddress<T>(address: string, open: () => T | Promise<T>): Promise<T> {
  try {
    socketEntry(address);
    return await open();
  } catch (error) {
    if (field(error, "code") !== "EADDRINUSE") throw error;
    const stale = await staleSocket(address);
    if (stale) {
      const current = socketEntry(address);
      if (current) {
        if (current.dev !== stale.dev || current.ino !== stale.ino || current.ctimeNs !== stale.ctimeNs) {
          throw new Error("The control socket changed during startup");
        }
        unlinkSync(address);
      }
    }
    socketEntry(address);
    return await open();
  }
}

/** A socket that is bound and accepts nothing here. Processes it is sent to listen on it with `server.listen(handle)`. */
export interface SharedSocket {
  getsockname?(out: { port?: number }): number;
  close(): void;
}

/** Binds without accepting, as `node:cluster` does for its workers. A null port binds the Unix socket at `address`. */
export function bindShared(address: string, port: number | null): SharedSocket {
  const create = Reflect.get(net, "_createServerHandle") as (address: string, port: number, family: number) => SharedSocket | number;
  const handle = port === null ? create(address, -1, -1) : create(address, port, 4);
  // libuv reports a taken TCP port when the bound address is first read.
  const failed = typeof handle === "number" ? handle : port === null ? 0 : handle.getsockname!({});
  if (failed) {
    if (typeof handle !== "number") handle.close();
    const code = getSystemErrorName(failed);
    throw Object.assign(new Error(`bind ${code} ${address}${port === null ? "" : `:${port}`}`), { code });
  }
  return handle as SharedSocket;
}

/**
 * Binds the control socket for the builds of one service. Until `started`, another provider starting in this home is
 * refused by the startup lock, because a bound socket refuses connections until its first build listens.
 */
export async function bindControl(home: string) {
  const socket = await openAddress(home);
  try {
    const startup = await lockStartup(socket.address);
    let released: PromiseLike<void> | undefined;
    const started = () => released ??= startup[Symbol.asyncDispose]();
    try {
      const handle = await claimAddress(socket.address, () => bindShared(socket.address, null));
      return {
        handle,
        started,
        async [Symbol.asyncDispose]() {
          await started();
          handle.close();
          await socket[Symbol.asyncDispose]();
        },
      };
    } catch (error) {
      await started();
      throw error;
    }
  } catch (error) {
    await socket[Symbol.asyncDispose]();
    throw socketError(socket.path, socket.address, error);
  }
}

/** Where a retired build still answers for the exports it published. */
export const retiredSocket = (pid: number) => `old-${pid}.sock`;

export async function listenRetired(server: Server, home: string) {
  const socket = await openAddress(home, retiredSocket(process.pid));
  try {
    server.listen(socket.address);
    await once(server, "listening");
    return socket;
  } catch (error) {
    await socket[Symbol.asyncDispose]();
    throw socketError(socket.path, socket.address, error);
  }
}

export async function listenControl(server: Server, home: string) {
  const socket = await openAddress(home);
  try {
    // A socket can refuse connections between bind and listen, even when its provider is alive.
    await using startup = await lockStartup(socket.address);
    await claimAddress(socket.address, async () => {
      server.listen(socket.address);
      await once(server, "listening");
    });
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

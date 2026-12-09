import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readMembershipBody, socketTransferLink, tlsPeerId } from "@fabric/contract/membership-tls";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { config, engine, floorMiB, mib, requirePageSize, resources, snapshot } from "./common.mjs";

const execute = promisify(execFile);
const directory = fabricHome();
const settings = await config(process.argv[2]);
const identity = await providerIdentity();
requirePageSize();
await resources(directory);

const binding = engine();
const baselineRoot = pathToFileURL(settings.baseline + "/");
const { createFileExports, fileGrantDecision } = await import(new URL("packages/provider/dist/src/file-exports.js", baselineRoot));
const { rootRdmaHelper } = await import(new URL("packages/guest/dist/src/rdma.js", baselineRoot));
const helper = await rootRdmaHelper(new URL("dist/node/", baselineRoot));
if (!helper) throw new Error("Installed helper is unavailable");
const interfaces = helper.interfaces.filter(link => link.address === settings.local);
if (interfaces.length !== 1 || interfaces[0].roce !== settings.device) throw new Error("Selected RoCEv2 cable is unavailable");
const origin = `https://${settings.local}:${settings.port}`;
const allowed = new Set([identity.id, settings.peer.id]);
const exports = createFileExports({ exporter: identity.id, origin: () => origin, accepted: async () => allowed,
  rdma: () => ({ helper, floorMiB }) });
const exportDirectory = join(directory, "export");
await mkdir(exportDirectory, { recursive: true, mode: 0o700 });
const mainFile = join(exportDirectory, "source");
await writeFile(mainFile, Buffer.alloc(mib, 0x53));
await exports.publish({ name: "phase-zero", directory: exportDirectory, mode: "ro",
  ttlMs: 3_600_000, allow: "enrolled" });

const grants = new Map();
let active;
let last;
const json = (response, status, result) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
};

function grant(caller, checks) {
  const refusal = fileGrantDecision({ caller, audience: caller, mode: "ro",
    published: { allow: { kind: "enrolled" }, mode: "ro" }, accepted: allowed });
  if (refusal) throw new Error(refusal);
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  for (const [key, grant] of grants) if (grant.expires <= now) grants.delete(key);
  if (grants.size >= 16) throw new Error("Benchmark grant capacity reached");
  grants.set(token, { caller, checks, expires: now + 60_000 });
  return token;
}

async function addHandle(link, path, id, scope, writable, durationMs, gate = false) {
  const file = await open(path, writable ? "r+" : "r");
  try { link.register(id, scope, file.fd, writable, binding.now() + BigInt(durationMs) * 1_000_000n, gate); }
  finally { await file.close(); }
  return { id, scope };
}

async function admit(body, caller) {
  const mount = typeof body.token === "string" && grants.get(body.token);
  if (!mount || mount.caller !== caller || mount.expires <= Date.now() || !allowed.has(caller) ||
      body.sender !== settings.peerAddress || body.receiver !== settings.local) {
    throw new Error("Session does not match the mount grant and cable");
  }
  if (active) throw new Error("One benchmark session can hold registered memory");
  grants.delete(body.token);
  await resources(directory);
  if (active) throw new Error("One benchmark session can hold registered memory");
  const id = randomBytes(16).toString("hex");
  const key = randomBytes(32);
  const policy = body.pollPolicy === undefined ? [] : [body.pollPolicy];
  const link = binding.start(settings.local, settings.peerAddress, 0, key, ...policy);
  const reservation = { id, link, caller, reserved: true };
  active = reservation;
  let refresh;
  void link.ready.catch(() => {});
  void link.closed.then(native => {
    clearInterval(refresh);
    reservation.reserved = false;
    last = { id, native, reserved: reservation.reserved };
    if (active === reservation) active = undefined;
  });
  try {
    const mounts = [await addHandle(link, mainFile, 1, 100, false, 1000)];
    if (mount.checks) {
      const raceFile = join(exportDirectory, "race-source");
      await writeFile(raceFile, Buffer.alloc(mib, 0x7d));
      mounts.push(await addHandle(link, raceFile, 2, 200, true, 1000));
      mounts.push(await addHandle(link, mainFile, 3, 300, false, 1000));
      mounts.push(await addHandle(link, mainFile, 4, 400, false, 1000, true));
    }
    // The scratch provider is the authority for its fixed allowlist. Renew from the start of the
    // local decision. An expired handle cannot be renewed.
    refresh = setInterval(() => {
      const started = binding.now();
      if (!allowed.has(caller)) return link.stop();
      const until = started + 1_000_000_000n;
      for (const handle of mounts) {
        if (handle.id !== 3) link.renew(handle.id, until);
      }
    }, 250);
    return { id, port: link.port, key: key.toString("hex"), mounts };
  } catch (error) {
    link.stop();
    await link.closed;
    throw error;
  }
}

const server = createServer({ ...identity, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false },
  async (req, res) => {
    try {
      if (!req.url.startsWith("/peer-link/")) {
        if (!await exports.route(req, res, req.url)) json(res, 404, {});
        return;
      }
      const socket = req.socket;
      const caller = socket instanceof TLSSocket && socket.getProtocol() === "TLSv1.3" ? tlsPeerId(socket) : undefined;
      const path = socketTransferLink(socket, "receiver");
      if (req.method !== "POST" || caller !== settings.peer.id || path.sender !== settings.peerAddress ||
          path.receiver !== settings.local) {
        json(res, 403, { error: "Expected the pinned peer on the benchmark cable" });
        return;
      }
      const body = JSON.parse((await readMembershipBody(req, 2048)).toString());
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a benchmark request");
      if (req.url === "/peer-link/grant") {
        json(res, 200, { token: grant(caller, body.checks === true) });
      } else if (req.url === "/peer-link/admit") {
        json(res, 200, await admit(body, caller));
      } else if (req.url === "/peer-link/snapshot") {
        const current = active?.id === body.id ? active : undefined;
        json(res, 200, { ...await snapshot(directory, current?.link), reserved: current?.reserved ?? false,
          closed: last?.id === body.id ? last : undefined });
      } else if (active && active.id === body.id && req.url === "/peer-link/child") {
        const { stdout } = await execute(process.execPath, ["-e", "process.stdout.write('child finished')"]);
        json(res, 200, { stdout, native: active.link.stats() });
      } else if (active && active.id === body.id && req.url === "/peer-link/drop") {
        const { link } = active;
        link.stop();
        json(res, 200, { native: await link.closed });
      } else {
        json(res, 404, {});
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, 400, { error: error.message });
    }
  });

server.listen(settings.port, settings.local);
await once(server, "listening");
console.log(JSON.stringify({ ready: origin, identity: identity.id }));
const shutdown = async () => {
  if (active) {
    const { link } = active;
    link.stop();
    await link.closed;
  }
  await exports.close();
  await server[Symbol.asyncDispose]();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

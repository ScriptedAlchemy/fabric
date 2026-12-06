import type { IncomingMessage } from "node:http";
import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseExportName } from "@fabric/contract";
import type { Job, Mount } from "@fabric/contract";
import { membershipBodyLimit, membershipProviderId, membershipWire } from "@fabric/contract/membership";
import { httpRequest, membershipReply, readMembershipBody } from "@fabric/contract/membership-tls";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import type { SharedFilesystemOptions } from "@fabric/client/filesystem-client";
import type { ExportAudience } from "@fabric/provider/file-exports";
import { serveFilesystemShare } from "@fabric/provider/filesystem-share";
import type { ShareOptions } from "@fabric/provider/filesystem-share";
import { fabricHome } from "@fabric/provider/provider-identity";
import type { KernelHandle } from "unkernel";
import { UsageError } from "./usage.ts";

export const shareUsage = "fabric share DIR [--as NAME] [--allow PROVIDER_ID] [--allow-all-members] [--mode ro|rw] [--ttl DURATION]";

function parseShareInvocation(args: readonly string[]) {
  const { positionals, values } = parseArgs({
    args: [...args], allowPositionals: true, options: { as: { type: "string" } },
  });
  const [dir] = positionals;
  if (!dir || positionals.length !== 1) throw new Error("Usage: fabric share DIR [--as NAME]");
  const root = resolve(dir);
  const name = parseExportName(values.as ?? basename(root));
  if (!name.ok) throw new TypeError(`Invalid export name: ${name.error.message} Use --as NAME to choose one.`);
  return { root, name: name.value };
}

export async function runShareCommand(args: readonly string[], options: ShareOptions, log = console.log) {
  const { root, name } = parseShareInvocation(args);
  const share = await serveFilesystemShare(root, name, options);
  try {
    log(`Exporting ${share.directory} as ${JSON.stringify(share.name)} at ${share.url}. Jobs need owner approval.`);
    return share;
  } catch (error) {
    await share[Symbol.asyncDispose]();
    throw error;
  }
}

export const processMountRefusal = "A workspace command runs as a native process and cannot mount an export. Mounts work in guest jobs (fabric run, fabric batch).";

export function parseMountArgument(argument: string): Mount {
  const separator = argument.indexOf(":");
  const rest = argument.slice(separator + 1);
  const marked = /:(ro|rw)$/.exec(rest);
  const at = marked ? rest.slice(0, -marked[0].length) : rest;
  const mode = marked?.[1] === "ro" ? "ro" : "rw";
  const name = parseExportName(argument.slice(0, separator));
  if (separator < 1 || !name.ok || !at.startsWith("/") || at.length < 2 || at.includes("\0") || (marked && marked[1] !== "ro" && marked[1] !== "rw")) {
    throw new TypeError("Use --mount EXPORT:/guest/path, --mount EXPORT:/guest/path:ro, or --mount EXPORT:/guest/path:rw");
  }
  return { export: name.value, at: `/${at.slice(1)}`, mode };
}

export async function mountJobShare(
  job: Job, guest: Pick<KernelHandle, "mount">, mount: Mount, grant: unknown,
  access: Omit<SharedFilesystemOptions, "export" | "mode">,
) {
  if (job.isolation === "process") {
    throw new Error(processMountRefusal);
  }
  if (job.backend === "native-vm") throw new Error("Fabric shares require the Wasm guest backend");
  if (!job.mounts?.some(item => item.at === mount.at && item.export === mount.export && item.mode === mount.mode)) {
    throw new Error("The guest job did not request this mount");
  }
  const fs = openSharedFilesystem(grant, { ...access, export: mount.export, mode: mount.mode });
  try {
    return await guest.mount(mount.at, fs, { readOnly: mount.mode === "ro" });
  } catch (error) {
    await Promise.resolve(fs.close?.()).catch(() => {});
    throw error;
  }
}

const dayMs = 24 * 60 * 60 * 1000;

export function grantTtl(value: string) {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  const unit = match?.[2];
  const ms = Number(match?.[1]) * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : Number.NaN);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > dayMs) throw new UsageError("--ttl needs a duration from 1ms to 24h, such as 30s, 10m, or 1h.");
  return ms;
}

function audienceText(allow: ExportAudience) {
  return allow.kind === "enrolled" ? "every member, including members that join later" : allow.ids.join(", ");
}

function firstLine(response: IncomingMessage) {
  response.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    let text = "";
    const onData = (chunk: string) => {
      text += chunk;
      const line = text.indexOf("\n");
      if (line < 0) return;
      response.off("data", onData);
      response.pause();
      resolve(text.slice(0, line));
    };
    response.on("data", onData);
    response.once("error", reject);
    response.once("aborted", () => reject(new Error("The provider closed the export before describing it")));
  });
}

function describedExport(value: unknown) {
  if (value === null || typeof value !== "object") throw new UsageError("The provider returned an unreadable export.");
  const record = value as Record<string, unknown>;
  const allow = record.allow;
  const audience: ExportAudience | undefined = allow !== null && typeof allow === "object" && "kind" in allow && allow.kind === "enrolled"
    ? { kind: "enrolled" }
    : allow !== null && typeof allow === "object" && "kind" in allow && allow.kind === "providers" && "ids" in allow &&
      Array.isArray(allow.ids) && allow.ids.every(id => typeof id === "string")
      ? { kind: "providers", ids: allow.ids.map(id => membershipProviderId(id)) }
      : undefined;
  if (typeof record.directory !== "string" || typeof record.name !== "string" || typeof record.exporter !== "string" ||
    (record.mode !== "ro" && record.mode !== "rw") || !audience) {
    throw new UsageError("The provider returned an unreadable export.");
  }
  return { directory: record.directory, name: record.name, exporter: record.exporter, mode: record.mode, allow: audience };
}

async function control(home: string, method: string, path: string, body?: unknown) {
  try {
    return await httpRequest({
      socketPath: join(home, "control.sock"), method, path,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      throw new UsageError(`No running Fabric provider at ${home}. Start fabric up or fabric join.`);
    }
    throw error;
  }
}

async function controlDocument<T>(home: string, method: string, path: string, decode: (bytes: Uint8Array) => T, body?: unknown) {
  const response = await control(home, method, path, body);
  return membershipReply(response, decode, membershipBodyLimit);
}

function parseShareCommand(args: readonly string[]) {
  let positionals, values;
  try {
    ({ positionals, values } = parseArgs({
      args: [...args], allowPositionals: true,
      options: {
        as: { type: "string" }, allow: { type: "string", multiple: true }, "allow-all-members": { type: "boolean" },
        mode: { type: "string", default: "rw" }, ttl: { type: "string", default: "10m" },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const [dir] = positionals;
  if (!dir || positionals.length !== 1) throw new UsageError(`Usage: ${shareUsage}`);
  if (values["allow-all-members"] && values.allow?.length) throw new UsageError("Use either --allow or --allow-all-members.");
  if (values.mode !== "ro" && values.mode !== "rw") throw new UsageError("--mode must be ro or rw.");
  const root = resolve(dir);
  const name = parseExportName(values.as ?? basename(root));
  if (!name.ok) throw new UsageError(`Invalid export name: ${name.error.message} Use --as NAME to choose one.`);
  const recipients = values.allow?.map(id => {
    try { return membershipProviderId(id); }
    catch { throw new UsageError(`--allow needs a provider id. ${id} is not one.`); }
  });
  return { root, name: name.value, mode: values.mode, ttlMs: grantTtl(values.ttl), recipients, everyone: values["allow-all-members"] === true };
}

export async function shareCommand(args: readonly string[], log = console.log) {
  const { root, name, mode, ttlMs, recipients, everyone } = parseShareCommand(args);
  const info = await stat(root).catch(error => {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    throw new UsageError(code === "ENOENT" ? `No such directory ${root}.` : error instanceof Error ? error.message : String(error));
  });
  if (!info.isDirectory()) throw new UsageError(`${root} is not a directory.`);
  const home = fabricHome();
  const { enrollment } = await controlDocument(home, "GET", "/", membershipWire.local);
  const allow = everyone ? "enrolled" : recipients?.length ? recipients : [enrollment.access.id];
  const response = await control(home, "POST", "/exports", { name, directory: root, mode, allow, ttlMs });
  if (response.statusCode !== 200) {
    const body = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
    const message = body !== null && typeof body === "object" && "error" in body ? String(body.error) : `The provider refused the export (HTTP ${response.statusCode}).`;
    throw new UsageError(message);
  }
  const published = describedExport(membershipWire.document(new TextEncoder().encode(await firstLine(response))));
  log(`Exporting ${published.directory} as ${JSON.stringify(published.name)} from ${published.exporter}, ${published.mode === "rw" ? "read-write" : "read-only"}.`);
  log(`Mount grants are issued to ${audienceText(published.allow)}. Each job gets its own grant, valid for that job only.`);
  await new Promise<void>(resolve => {
    if (response.destroyed) { resolve(); return; }
    const stop = () => { response.destroy(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    response.once("close", () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      resolve();
    });
    response.resume();
  });
  return 0;
}

export async function unshareCommand(args: readonly string[]) {
  const { positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {} });
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("Usage: fabric unshare NAME");
  const name = parseExportName(positionals[0]);
  if (!name.ok) throw new UsageError(name.error.message);
  const home = fabricHome();
  const response = await control(home, "DELETE", `/exports/${encodeURIComponent(name.value)}`);
  const body = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
  if (response.statusCode === 404) throw new UsageError(`No export ${JSON.stringify(name.value)} on this provider.`);
  if (response.statusCode !== 200 || body === null || typeof body !== "object" || !("removed" in body) || body.removed !== true) {
    throw new UsageError(`The provider refused to remove ${JSON.stringify(name.value)}.`);
  }
  console.log(`Stopped exporting ${JSON.stringify(name.value)}.`);
  return 0;
}

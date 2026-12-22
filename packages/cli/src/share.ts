import { addAbortListener } from "node:events";
import type { IncomingMessage } from "node:http";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseExportName, parseExportSnapshot } from "@fabric/contract";
import { maxGrantTtlMs, membershipBodyLimit, membershipProviderId, membershipWire } from "@fabric/contract/membership";
import { membershipReply, readMembershipBody } from "@fabric/contract/membership-tls";
import type { ExportAudience } from "@fabric/provider/file-exports";
import { fabricHome } from "@fabric/provider/provider-identity";
import { errorMessage, field } from "@fabric/contract/wire";
import { requestControl } from "./control-socket.ts";
import { stopWithParent } from "./parent.ts";
import { shareUsage, UsageError } from "./usage.ts";

export const publicationIdHeader = "fabric-publication-id";

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? String(field(error, "code")) : "";

export const validPublicationId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function grantTtl(value: string) {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  const unit = match?.[2];
  const ms = Number(match?.[1]) * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : Number.NaN);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > maxGrantTtlMs) throw new UsageError("--ttl needs a duration from 1ms to 24h, such as 30s, 10m, or 1h.");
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
    const incomplete = () => reject(new Error("The provider closed the export before describing it"));
    response.once("end", incomplete);
    response.once("aborted", incomplete);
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
  const snapshot = Object.hasOwn(record, "snapshot") ? parseExportSnapshot(record.snapshot) : undefined;
  if (snapshot && (!snapshot.ok || record.mode !== "ro")) throw new UsageError("The provider returned an unreadable snapshot ID.");
  return { directory: record.directory, name: record.name, exporter: record.exporter, mode: record.mode, allow: audience,
    ...(snapshot && { snapshot: snapshot.value }) };
}

async function control(home: string, method: string, path: string, { signal, publicationId, body }: {
  signal: AbortSignal; publicationId?: string | undefined; body?: unknown;
}) {
  try {
    return await requestControl(home, {
      method, path, signal,
      headers: {
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(publicationId !== undefined && { [publicationIdHeader]: publicationId }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch (error) {
    signal.throwIfAborted();
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      throw new UsageError(`No running Fabric provider at ${home}. Start fabric up or fabric join.`, { cause: error });
    }
    throw error;
  }
}

function controlDeadline(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function parseShareCommand(args: readonly string[]) {
  let positionals, values;
  try {
    ({ positionals, values } = parseArgs({
      args: [...args], allowPositionals: true,
      options: {
        as: { type: "string" }, allow: { type: "string", multiple: true }, "allow-all-members": { type: "boolean" },
        mode: { type: "string" }, snapshot: { type: "boolean" }, "keep-running": { type: "boolean" }, ttl: { type: "string", default: "10m" },
      },
    }));
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
  const [dir] = positionals;
  if (!dir || positionals.length !== 1) throw new UsageError(`Usage: ${shareUsage}`);
  if (values["allow-all-members"] && values.allow?.length) throw new UsageError("Use either --allow or --allow-all-members.");
  const mode = values.mode ?? (values.snapshot ? "ro" : "rw");
  if (mode !== "ro" && mode !== "rw") throw new UsageError("--mode must be ro or rw.");
  if (values.snapshot && mode !== "ro") throw new UsageError("--snapshot requires read-only mode.");
  const root = resolve(dir);
  const name = parseExportName(values.as ?? basename(root));
  if (!name.ok) throw new UsageError(`Invalid export name: ${name.error.message} Use --as NAME to choose one.`);
  const recipients = values.allow?.map(id => {
    try { return membershipProviderId(id); }
    catch { throw new UsageError(`--allow needs a provider id. ${id} is not one.`); }
  });
  return { root, name: name.value, mode, snapshot: values.snapshot, ttlMs: grantTtl(values.ttl), recipients, everyone: values["allow-all-members"] === true,
    keepRunning: values["keep-running"] === true } as const;
}

export async function publishExport(home: string, options: {
  name: string; directory: string; mode: "ro" | "rw"; allow: "enrolled" | readonly string[]; ttlMs: number; snapshot?: true; guestOwners?: true;
}, publicationId?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const opening = new AbortController();
  using cancellation = signal && addAbortListener(signal, () => opening.abort(signal.reason));
  using deadline = options.snapshot ? undefined : addAbortListener(AbortSignal.timeout(30_000), () =>
    opening.abort(new Error(`Timed out publishing ${options.name} on the local provider.`)));
  const response = await control(home, "POST", "/exports", { body: options, publicationId, signal: opening.signal });
  if (response.statusCode !== 200) {
    const body = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
    const message = body !== null && typeof body === "object" && "error" in body ? String(body.error) : `The provider refused the export (HTTP ${response.statusCode}).`;
    throw new UsageError(message);
  }
  try {
    const published = describedExport(membershipWire.document(new TextEncoder().encode(await firstLine(response))));
    if (Boolean(published.snapshot) !== Boolean(options.snapshot)) throw new UsageError("The provider did not confirm the requested export mode.");
    return { published, response };
  } catch (error) {
    response.destroy();
    opening.signal.throwIfAborted();
    throw error;
  }
}

export async function shareCommand(args: readonly string[], signal: AbortSignal, log = console.log) {
  signal.throwIfAborted();
  const { root, name, mode, snapshot, ttlMs, recipients, everyone, keepRunning } = parseShareCommand(args);
  if (!keepRunning) stopWithParent();
  const info = await stat(root).catch(error => {
    const code = errorCode(error);
    throw new UsageError(code === "ENOENT" ? `No such directory ${root}.` : errorMessage(error));
  });
  if (!info.isDirectory()) throw new UsageError(`${root} is not a directory.`);
  const home = fabricHome();
  const infoResponse = await control(home, "GET", "/", { signal: controlDeadline(signal) });
  const { enrollment } = await membershipReply(infoResponse, membershipWire.local, membershipBodyLimit);
  const allow = everyone ? "enrolled" : recipients?.length ? recipients : [enrollment.access.id];
  const { response, published } = await publishExport(home, { name, directory: root, mode, allow, ttlMs, ...(snapshot && { snapshot: true }) }, undefined, signal);
  log(`Exporting ${published.directory} as ${JSON.stringify(published.name)} from ${published.exporter}, ${published.mode === "rw" ? "read-write" : "read-only"}.`);
  if (published.snapshot) log(`Mount this snapshot with --mount ${published.name}@${published.snapshot}:/guest/path.`);
  log(`Mount grants are issued to ${audienceText(published.allow)}. Each job gets its own grant, valid for that job only.`);
  using cancellation = addAbortListener(signal, () => { response.destroy(); });
  if (!response.destroyed) {
    await new Promise<void>(resolve => {
      response.once("close", resolve);
      response.resume();
    });
  }
  return 0;
}

/** Withdraw a local export, optionally only the identified publication. Returns false when none matches. */
export async function withdrawExport(home: string, name: string, publicationId?: string, signal?: AbortSignal) {
  const deadline = controlDeadline(signal);
  let response, body;
  try {
    response = await control(home, "DELETE", `/exports/${encodeURIComponent(name)}`, { publicationId, signal: deadline });
    body = membershipWire.document(await readMembershipBody(response, membershipBodyLimit));
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error(`Timed out withdrawing ${name} from the local provider. Cleanup is unconfirmed.`, { cause: error });
    throw error;
  }
  const removed = body !== null && typeof body === "object" && "removed" in body ? body.removed : undefined;
  if (response.statusCode === 404 && (removed === false || publicationId === undefined)) return false;
  if (response.statusCode !== 200 || removed !== true) {
    throw new UsageError(`The provider refused to remove ${JSON.stringify(name)}.`);
  }
  return true;
}

/** The directories this home's provider exports now, or the ones of the build behind `socket`. None without a provider. */
export async function exportedDirectories(home: string, socket?: string): Promise<string[]> {
  let response;
  try { response = await requestControl(home, { method: "GET", path: "/exports", signal: AbortSignal.timeout(4_000) }, socket); }
  catch (error) {
    if (["ENOENT", "ECONNREFUSED"].includes(errorCode(error))) return [];
    throw error;
  }
  const directories = field(await membershipReply(response, membershipWire.document, membershipBodyLimit), "directories");
  if (!Array.isArray(directories) || !directories.every(path => typeof path === "string")) throw new Error("The provider did not list its exports.");
  return directories;
}

/** Whether the export is gone: withdrawn now or earlier, or its provider no longer runs to serve it. */
export async function withdrawalConfirmed(home: string, name: string, publicationId: string) {
  try {
    await withdrawExport(home, name, publicationId);
    return true;
  } catch (error) {
    return ["ENOENT", "ECONNREFUSED"].includes(String(field(field(error, "cause"), "code")));
  }
}

export async function unshareCommand(args: readonly string[], signal: AbortSignal) {
  const { positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {} });
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("Usage: fabric unshare NAME");
  const name = parseExportName(positionals[0]);
  if (!name.ok) throw new UsageError(name.error.message);
  if (!await withdrawExport(fabricHome(), name.value, undefined, signal)) throw new UsageError(`No export ${JSON.stringify(name.value)} on this provider.`);
  console.log(`Stopped exporting ${JSON.stringify(name.value)}.`);
  return 0;
}

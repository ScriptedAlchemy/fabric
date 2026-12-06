import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { parseExportName, parseMountGrant, parseProviderId } from "@fabric/contract";
import type { ExportName, JobId, MountGrant, ProviderId } from "@fabric/contract";
import { createFilesystemServer } from "./filesystem-provider.ts";
import type { FilesystemAccess } from "./filesystem-provider.ts";

export interface MountJobIdentity {
  readonly provider: ProviderId;
  readonly job: JobId;
}

export interface ShareOptions {
  readonly exporter: ProviderId;
  readonly allowOrigins?: readonly string[];
  readonly credentialHeaders?: readonly string[];
  /** Resolve the authenticated job through the membership adapter. */
  authenticate(request: IncomingMessage): MountJobIdentity | undefined | Promise<MountJobIdentity | undefined>;
}

export interface MountApproval extends MountJobIdentity {
  readonly mode: MountGrant["mode"];
  readonly expiresAt: number;
}

function key(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function serveFilesystemShare(directory: string, name: ExportName, { exporter: owner, allowOrigins, credentialHeaders, authenticate }: ShareOptions) {
  const parsedName = parseExportName(name);
  if (!parsedName.ok) throw new TypeError(parsedName.error.message);
  const exporter = parseProviderId(owner);
  if (!exporter.ok) throw new TypeError(exporter.error.message);
  if (typeof authenticate !== "function") throw new TypeError("A share needs an authenticated job adapter");
  const root = await realpath(directory);
  const prefix = `/share/${parsedName.value}/`;
  const approvals = new Map<string, FilesystemAccess & MountJobIdentity>();
  const server = await createFilesystemServer({
    root,
    ...(allowOrigins !== undefined && { allowOrigins }),
    access: {
      route: `${prefix}v1/filesystem`,
      ...(credentialHeaders !== undefined && { credentialHeaders }),
      async authorize(request) {
        const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? "")?.[1];
        if (token === undefined) return undefined;
        const scope = key(token);
        const issued = approvals.get(scope);
        if (!issued) return undefined;
        const identity = await authenticate(request);
        return identity?.job === issued.job && identity.provider === issued.provider && approvals.get(scope) === issued ? issued : undefined;
      },
    },
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    server.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("A filesystem share needs a TCP address");
  const url = `http://127.0.0.1:${address.port}${prefix}`;
  let closing: Promise<void> | undefined;

  return {
    name: parsedName.value,
    directory: root,
    exporter: exporter.value,
    url,
    approve({ provider, job, mode, expiresAt }: MountApproval): MountGrant {
      if (closing) throw new Error("The filesystem share is closed");
      const binding = parseProviderId(provider);
      if (!binding.ok) throw new TypeError(binding.error.message);
      const now = Date.now();
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new RangeError("The mount grant must expire in the future");
      const token = randomBytes(32).toString("hex");
      const grant = parseMountGrant({ export: parsedName.value, exporter: exporter.value, url, token, job, mode, expiresAt });
      if (!grant.ok) throw new TypeError(grant.error.message);
      for (const [scope, issued] of approvals) if (issued.expiresAt <= now) approvals.delete(scope);
      const scope = key(token);
      approvals.set(scope, { scope, provider: binding.value, job: grant.value.job, mode: grant.value.mode, expiresAt });
      return grant.value;
    },
    [Symbol.asyncDispose]() {
      approvals.clear();
      return closing ??= server[Symbol.asyncDispose]();
    },
  };
}

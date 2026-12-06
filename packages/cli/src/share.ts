import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseExportName } from "@fabric/contract";
import type { Job, Mount } from "@fabric/contract";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import type { SharedFilesystemOptions } from "@fabric/client/filesystem-client";
import { serveFilesystemShare } from "@fabric/provider/filesystem-share";
import type { ShareOptions } from "@fabric/provider/filesystem-share";
import type { KernelHandle } from "unkernel";
import { UsageError } from "./usage.ts";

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

export function parseMountArgument(argument: string) {
  const separator = argument.indexOf(":");
  const modeSeparator = argument.lastIndexOf(":");
  const at = argument.slice(separator + 1, modeSeparator);
  const mode = argument.slice(modeSeparator + 1);
  if (separator < 1 || !at.startsWith("/") || (mode !== "ro" && mode !== "rw")) {
    throw new TypeError("Use --mount EXPORT:/guest/path:ro or --mount EXPORT:/guest/path:rw");
  }
  return { export: argument.slice(0, separator), at, mode };
}

export async function mountJobShare(
  job: Job, guest: Pick<KernelHandle, "mount">, mount: Mount, grant: unknown,
  access: Omit<SharedFilesystemOptions, "export" | "mode">,
) {
  if (job.isolation === "process") {
    throw new Error("A workspace command runs as a native process and cannot mount an export. Mounts work in guest jobs (fabric run, fabric batch).");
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

export async function shareCommand(args: readonly string[]): Promise<never> {
  try {
    parseShareInvocation(args);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  throw new UsageError("fabric share needs a membership authorizer. This command does not export a directory, approve a job, or invent a provider identity.");
}

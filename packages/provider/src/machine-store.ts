import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { requireDisk } from "@fabric/guest/disk-backing";
import { cacheDirectory } from "@fabric/guest/native";
import { createExportFileTables } from "./file-locks.ts";
import { createFilesystemOperations } from "./filesystem-provider.ts";
import { privateDirectory } from "./provider-identity.ts";

/** One directory for the machine and its user, whichever provider or fabric runs the guest. */
export const machineStoreDirectory = () => join(cacheDirectory(), "machine");

/**
 * What guests of this machine keep between them, such as finished project setups. It outlives every guest and provider.
 * Mounts of one provider contend for the same file locks. Two providers of one machine do not, so whatever writes here
 * publishes by rename and takes a lock only to save work.
 */
export function machineStore(directory = machineStoreDirectory()) {
  let opened: ReturnType<typeof open> | undefined;
  async function open() {
    await privateDirectory(directory);
    await requireDisk(directory, "The machine store");
    return createFilesystemOperations(directory, createExportFileTables());
  }
  return {
    async mount() {
      // A failed open is tried again, because a volume can come back.
      const operations = await (opened ??= open().catch(error => { opened = undefined; throw error; }));
      const access = { scope: randomBytes(16).toString("hex"), mode: "rw" as const };
      return { execute: (command: unknown) => operations.execute(command, access), close: () => operations.closeScope(access.scope) };
    },
    async close() { await (await opened?.catch(() => undefined))?.close(); },
  };
}

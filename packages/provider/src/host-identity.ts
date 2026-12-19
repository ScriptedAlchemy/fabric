import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { ProviderId } from "@fabric/contract";

const execute = promisify(execFile);

/** The machine's own identifier: its platform UUID on macOS, its systemd machine ID on Linux. */
async function machineIdentifier() {
  if (process.platform === "darwin") {
    const { stdout } = await execute("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: 2_000 });
    return /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1];
  }
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const id = (await readFile(file, "utf8").catch(() => "")).trim();
    if (id) return id;
  }
}

/**
 * A digest of the machine's identifier, the same for every provider this machine runs in any fabric. The hostname
 * plays no part, so a renamed machine keeps it. A machine with no readable identifier, such as a container, digests
 * the provider ID instead, so each of its providers counts as its own machine.
 */
export async function hostIdentity(provider: ProviderId) {
  const id = await machineIdentifier().catch(() => undefined);
  return createHash("sha256").update(`fabric-host\0${id?.toLowerCase() ?? provider}`).digest("hex");
}

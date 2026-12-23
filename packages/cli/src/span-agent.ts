import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GuestArchitecture } from "@fabric/contract";

const basePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// Every member mounts the span's shared directory here, and the agent binds its tmp, var-tmp and home over /tmp,
// /var/tmp and the user's home directory.
export const sharedDir = "/run/fabric-span/shared";

// The agent is written while the root is still writable, at a path no user program is pointed at. It then makes the
// root read-only before it starts anything.
export const memberBootstrap = (privateDisk: boolean) => `saved_path=$PATH
PATH=${basePath}
bytes=$1
test "$bytes" -gt 0 || exit 1
mkdir -p /run/fabric-span
agent=/run/fabric-span/agent
head -c "$bytes" > "$agent"
test "$(wc -c < "$agent")" -eq "$bytes"
chmod 755 "$agent"
export PATH="$saved_path"
unset PWD OLDPWD SHLVL _
exec "$agent" member --name "$2" ${privateDisk ? "--work-disk" : `--shared ${sharedDir} \${4:+--work-disk}`} \${3:+--user "$3"}`;

export async function readAgent(architecture: GuestArchitecture) {
  // Loaded on first use, so a program that supplies its own agent never locates a build directory.
  const { buildDir } = await import("./build-dir.ts");
  const path = join(buildDir, "span", `linux-${architecture}`, "fabric-span");
  return readFile(path).catch(error => {
    throw new Error(`Could not load the span agent at ${path}. Run npm run build:native.`, { cause: error });
  });
}

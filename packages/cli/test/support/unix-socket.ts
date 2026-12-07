import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Probe the real capability, not the environment name or a product test result. */
async function unavailable(): Promise<false | string> {
  if (process.platform === "win32") return "needs Unix-domain sockets";
  const directory = await mkdtemp(join(tmpdir(), "fabric-unix-probe-"));
  const server = createServer(socket => socket.end());
  let client: Socket | undefined;
  try {
    server.listen(join(directory, "probe.sock"));
    await once(server, "listening", { signal: AbortSignal.timeout(2_000) });
    client = createConnection(join(directory, "probe.sock"));
    await once(client, "connect", { signal: AbortSignal.timeout(2_000) });
    return false;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (typeof code === "string" && ["EPERM", "EACCES", "EAFNOSUPPORT", "EPROTONOSUPPORT", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) {
      return `Unix-domain sockets are unavailable in this environment (${code})`;
    }
    throw error;
  } finally {
    client?.destroy();
    await server[Symbol.asyncDispose]();
    await rm(directory, { recursive: true, force: true });
  }
}

export const unixSocketUnavailable = await unavailable();

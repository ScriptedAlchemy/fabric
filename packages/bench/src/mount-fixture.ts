import { randomBytes, randomUUID } from "node:crypto";
import { parseJobId, parseProviderId } from "@fabric/contract";
import type { MountJobIdentity, ShareOptions } from "@fabric/provider/filesystem-share";

export const fixtureSessionHeader = "x-fabric-mount-fixture";

export function createMountFixture(allowOrigins: readonly string[] = []) {
  const exporter = parseProviderId(`SHA256:${"1".repeat(64)}`);
  const provider = parseProviderId(`SHA256:${"2".repeat(64)}`);
  if (!exporter.ok || !provider.ok) throw new Error("Invalid fixture provider ID");
  const sessions = new Map<string, MountJobIdentity>();
  const options: ShareOptions = {
    exporter: exporter.value, allowOrigins, credentialHeaders: [fixtureSessionHeader],
    authenticate(request) {
      const token = request.headers[fixtureSessionHeader];
      return typeof token === "string" ? sessions.get(token) : undefined;
    },
  };

  return {
    options,
    session() {
      const job = parseJobId(randomUUID());
      if (!job.ok) throw new Error(job.error.message);
      const token = randomBytes(32).toString("hex");
      const identity = { provider: provider.value, job: job.value };
      sessions.set(token, identity);
      return {
        identity, headers: { [fixtureSessionHeader]: token },
        fetch(url, init) {
          const headers = new Headers(init?.headers);
          headers.set(fixtureSessionHeader, token);
          return fetch(url, { ...init, headers });
        },
        [Symbol.dispose]() { sessions.delete(token); },
      } satisfies { identity: MountJobIdentity; headers: Record<string, string>; fetch: typeof fetch } & Disposable;
    },
  };
}

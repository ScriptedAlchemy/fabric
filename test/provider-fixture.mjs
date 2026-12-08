import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pinnedRequest } from "@fabric/contract/membership-tls";
import { createJobServer } from "@fabric/provider/job-server";
import { computeMembership } from "@fabric/provider/membership-service";
import { MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";

export const wasmBackend = { kind: "wasm", cost: "emulated", wasmKernel: "a".repeat(64), jit: false };

export function guestResult(job, result = {}) {
  return { exitCode: 0, stdout: job.command, stderr: "",
    placement: { mode: "local", guest: { onlineCpus: job.cpus, online: job.cpus === 1 ? "0" : `0-${job.cpus - 1}`,
      linuxMemTotalMiB: Math.max(1, job.memoryMiB - 32) } },
    timing: { bootMs: 1, execMs: 2, stopMs: 1 }, ...result };
}

/** Exercise the current TLS/membership routes with an in-process guest adapter. */
export async function providerFixture(t, { cleanup = () => {}, startGuest = () => ({}), guestBackends = [wasmBackend],
  workspaces, roots, directory: suppliedDirectory, allowOrigins, host = {}, limits = {}, readAvailableMemoryMiB = () => 65_536 } = {}) {
  const directory = suppliedDirectory ?? await mkdtemp(join(tmpdir(), "fabric-provider-test-"));
  const key = await providerIdentity(join(directory, "identity"));
  const token = randomBytes(32).toString("base64url");
  let server, address;
  const config = { maxCpus: 8, maxMemoryMiB: 1024, memoryBudgetMiB: 768, concurrency: 8, maxSeconds: 10, ...limits };
  const budget = config.memoryBudgetMiB ?? config.maxMemoryMiB * config.concurrency;
  const membership = computeMembership({ id: key.id, address: () => address, authority: undefined,
    verify(credential) {
      if (credential !== token) throw new MembershipError(401, "A current member grant is required");
      return key.id;
    },
    capabilities: () => ({ schema: 1, id: key.id, name: host.name ?? "test", platform: process.platform,
      workspaces: Object.keys(workspaces ?? {}),
      release: { name: `fabric_${"a".repeat(64)}`, publisher: key.id, version: "0.0.0", artifactManifest: "a".repeat(64) },
      contracts: { "fabric.run": [1] }, backends: [...guestBackends,
        ...(workspaces ? [{ kind: "process", cost: "host-user", user: "fixture" }] : [])], unavailable: [],
      limits: { cores: config.maxCpus, capacitySlots: config.concurrency,
        maxGuestMemoryMiB: Math.min(config.maxMemoryMiB, budget), maxSeconds: config.maxSeconds },
    }),
    offer: (withRoots, withRdma) => ({ ...(withRoots && roots && { roots: roots.offer(withRdma) }), provider: key.id, freeCores: server.freeCores(), freeSlots: server.freeSlots(),
      freeMemoryMiB: server.freeMemoryMiB(), freeGuestBudgetMiB: server.freeGuestBudgetMiB(), at: Date.now() }),
  });
  const adapter = startGuest === null ? {} : { startGuest: async (job, context) => guestResult(job, await startGuest(job, context)) };
  const common = { membership, providerId: key.id, tls: { key: key.key, cert: key.cert,
    requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" }, ...adapter, guestBackends, allowOrigins,
    readAvailableMemoryMiB, roots };
  server = workspaces ? await createWorkspaceServer({ ...common, workspaces, name: host.name ?? "test",
    cpus: config.maxCpus, concurrency: config.concurrency, maxSeconds: config.maxSeconds, memoryFloorMiB: config.memoryFloorMiB,
    maxMemoryMiB: config.maxMemoryMiB, memoryBudgetMiB: config.memoryBudgetMiB })
    : createJobServer({ ...common, host, limits: config });
  t.after(async () => {
    try { await cleanup(); }
    finally {
      server.cancelJobs();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      if (suppliedDirectory === undefined) await rm(directory, { recursive: true, force: true });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = { id: key.id, url: `https://127.0.0.1:${server.address().port}` };
  const fetch = async (url, { headers, method = "GET", body, signal } = {}) => {
    const target = new URL(url);
    if (target.origin !== address.url) throw new Error("Fixture transport is bound to its provider");
    const response = await pinnedRequest(address, target.pathname + target.search, {
      method, headers: Object.fromEntries(new Headers(headers)), ...(body !== undefined && { body }), ...(signal && { signal }),
    }, key);
    const replyHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) replyHeaders.append(name, item);
    }
    if ([204, 205, 304].includes(response.statusCode)) {
      response.resume();
      return new Response(null, { status: response.statusCode, headers: replyHeaders });
    }
    return new Response(Readable.toWeb(response), { status: response.statusCode, headers: replyHeaders });
  };
  const request = (path, init = {}) => fetch(address.url + path,
    { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const submit = (body = {}, { id = randomUUID(), kind = "guest-jobs", ...init } = {}) => request(`/v1/${kind}/${key.id}/${id}`, {
    ...init, method: "POST", headers: { "content-type": "application/json", ...init.headers },
    body: JSON.stringify(kind === "guest-jobs"
      ? { isolation: "guest", where: { kind: "any" }, command: "work", cpus: 1, memoryMiB: 512, ...body }
      : body),
  });
  const view = async () => (await request("/v1/membership/view")).json();
  return { server, directory, key, token, address, url: address.url, fetch, request, submit, view };
}

export async function events(response) {
  return (await response.text()).trim().split("\n").filter(Boolean).map(JSON.parse);
}

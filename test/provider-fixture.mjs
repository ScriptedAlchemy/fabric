import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pinnedRequest } from "@fabric/contract/membership-tls";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { PeerSessions } from "@fabric/peer";
import { createJobServer } from "@fabric/provider/job-server";
import { computeMembership } from "@fabric/provider/membership-service";
import { MembershipError } from "@fabric/provider/membership-store";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { guestArchitecture } from "@fabric/contract";

export const wasmBackend = { kind: "wasm", cost: "emulated", wasmKernel: "a".repeat(64), jit: false };

export function guestResult(job, result = {}) {
  return { exitCode: 0, stdout: job.command, stderr: "",
    placement: { mode: "local", guest: { onlineCpus: job.cpus, online: job.cpus === 1 ? "0" : `0-${job.cpus - 1}`,
      linuxMemTotalMiB: Math.max(1, job.memoryMiB - 32) } },
    timing: { bootMs: 1, execMs: 2, stopMs: 1 }, ...result };
}

/** Exercise the provider's TLS routes and peer job calls with an in-process guest adapter. */
export async function providerFixture(t, { cleanup = () => {}, startGuest = () => ({}), guestBackends = [wasmBackend],
  owner, verify, connectSpanPeer, observePeer, workspaces, roots, workDisks, admissionRefusal, idleCores, heldElsewhere, protectedMemoryMiB, admissionLog, directory: suppliedDirectory, host = {}, limits = {},
  allowGuestNetwork = false, nativeDirectNetwork, nativeDirectNetworkReason,
  readAvailableMemoryMiB = () => 65_536 } = {}) {
  const directory = suppliedDirectory ?? await mkdtemp(join(tmpdir(), "fabric-provider-test-"));
  const key = await providerIdentity(join(directory, "identity"));
  const token = randomBytes(32).toString("base64url");
  let server, address;
  const config = { maxCpus: 8, maxMemoryMiB: 1024, memoryBudgetMiB: 768, concurrency: 8, maxSeconds: 10, ...limits };
  const budget = config.memoryBudgetMiB ?? config.maxMemoryMiB * config.concurrency;
  const membership = computeMembership({ id: key.id, address: () => address, authority: undefined, admissionRefusal,
    verify(credential) {
      if (verify) return verify(credential);
      if (credential !== token) throw new MembershipError(401, "A current member grant is required");
      return owner ?? key.id;
    },
    capabilities: () => ({ schema: 1, id: key.id, name: host.name ?? "test", host: createHash("sha256").update(key.id).digest("hex"), platform: process.platform, architecture: guestArchitecture(process.arch),
      workspaces: Object.keys(workspaces ?? {}),
      release: { name: `fabric_${"a".repeat(64)}`, publisher: key.id, version: "0.0.0", artifactManifest: "a".repeat(64) },
      backends: [...guestBackends,
        ...(workspaces ? [{ kind: "process", cost: "host-user", user: "fixture" }] : [])], unavailable: [],
      ...(allowGuestNetwork && { directNetworking: true }),
      ...(allowGuestNetwork && nativeDirectNetwork === false && guestBackends.some(b => b.kind === "native-vm") &&
        { nativeNetworkRefusal: nativeDirectNetworkReason ?? "Direct networking unavailable" }),
      limits: { cores: config.maxCpus, capacitySlots: config.concurrency,
        maxGuestMemoryMiB: Math.min(config.maxMemoryMiB, budget), maxSeconds: config.maxSeconds },
    }),
    offer: () => ({ ...(roots && { roots: roots.offer() }), provider: key.id, freeCores: server.freeCores(), freeSlots: server.freeSlots(),
      ...server.memoryOffer(), at: Date.now() }),
  });
  const adapter = startGuest === null ? {} : { startGuest: async (job, context) => guestResult(job, await startGuest(job, context)) };
  const common = { membership, providerId: key.id, tls: { key: key.key, cert: key.cert,
    requestCert: true, rejectUnauthorized: false, minVersion: "TLSv1.3" }, ...adapter, guestBackends,
    allowGuestNetwork, ...(nativeDirectNetwork !== undefined && { nativeDirectNetwork }),
    ...(nativeDirectNetworkReason !== undefined && { nativeDirectNetworkReason }),
    idleCores, heldElsewhere, protectedMemoryMiB, admissionLog, readAvailableMemoryMiB, roots, ...(connectSpanPeer && { connectSpanPeer }), ...(workDisks && { workDisks }) };
  server = workspaces ? await createWorkspaceServer({ ...common, workspaces, name: host.name ?? "test",
    cpus: config.maxCpus, concurrency: config.concurrency, maxSeconds: config.maxSeconds, memoryFloorMiB: config.memoryFloorMiB,
    maxMemoryMiB: config.maxMemoryMiB, memoryBudgetMiB: config.memoryBudgetMiB })
    : createJobServer({ ...common, host, limits: config });
  const peers = new PeerSessions({ key, localLinks: [], provider: key.id, admit: async () => true,
    handle: (session, frame, body, signal) => {
      const handle = () => server.handlePeer(session, frame, body, signal);
      return observePeer ? observePeer(session, frame, body, signal, handle) : handle();
    } });
  server.on("upgrade", (request, socket, head) => { void peers.accept(request, socket, head); });
  const jobs = new PeerJobClient({ key });
  t.after(async () => {
    try { await cleanup(); }
    finally {
      jobs.close();
      peers.close();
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
  /**
   * Submit a job on a peer session. Resolves at admission with status 200 and the job's `stream` of events and
   * outcome, or with the refusal's status. `cancel()` aborts the submission.
   */
  const submit = (body = {}, { id = randomUUID(), kind = "guest-jobs", grant = token, mountGrants = [], signal, settle, client = jobs } = {}) => {
    const controller = new AbortController();
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const job = kind === "guest-jobs"
      ? { isolation: "guest", where: { kind: "any" }, command: "work", cpus: 1, memoryMiB: 512, ...body }
      : body;
    const events = [];
    const admitted = Promise.withResolvers();
    const result = client.submit(address, { kind: kind === "guest-jobs" ? "guest" : "workspace", id, grant, job, mountGrants },
      { signal: stop, settle, onEvent: event => events.push(event), onAdmitted: () => admitted.resolve() });
    const stream = result.then(ended => "outcome" in ended ? [...events, ended.outcome] : [...events, ended]);
    const cancel = reason => controller.abort(reason);
    return Promise.race([admitted.promise.then(() => ({ status: 200, id, stream, cancel })), result.then(ended => ({
      status: "refused" in ended ? ended.refused.status : 0, id, stream, cancel, refusal: ended.refused, ended }))]);
  };
  const view = async () => (await request("/v1/membership/view")).json();
  return { server, directory, key, token, address, peers, url: address.url, fetch, request, submit, view,
    client: () => { const client = new PeerJobClient({ key }); t.after(() => client.close()); return client; } };
}

/** A submission's events followed by its outcome, or by how the submission ended on the client. */
export function events(submission) {
  return submission.stream;
}

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

import { authenticatePeer, createLease, leaseTtlMs, providerOrigin, requestLease, validLinks } from "./leases.mjs";
import { needsNumaPlacement, normalizePolicy, placementCapability, placementCapacity, requiredCapabilities } from "./policy.mjs";
import { minimumFabricMemoryMiB } from "./kernel-info.mjs";
import { directRdmaPair, pairLinks } from "./pair-links.mjs";

const maxBody = 16 * 1048576;

class RequestError extends Error {
  constructor(status, error, refusedProvider) {
    super(error.message);
    this.refusedProvider = refusedProvider;
    this.status = status;
    this.error = error;
  }
}

function digest(value) {
  return createHash("sha256").update(value).digest();
}

export function serialize(error) {
  return { name: error?.name ?? "Error", message: String(error?.message ?? error),
    ...(error?.code !== undefined && { code: error.code }),
    ...(error?.capability !== undefined && { capability: error.capability, reason: error.reason }) };
}

async function readBody(request, limit = maxBody) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, { name: "TooLarge", message: `Request body exceeds ${limit} bytes` });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(body) {
  try { return JSON.parse(body.toString("utf8")); }
  catch { throw new RequestError(400, { name: "BadRequest", message: "Request body is not JSON" }); }
}

const bad = message => new RequestError(400, { name: "BadRequest", message });

export function validateJob(body, limits) {
  if (!body || typeof body !== "object") throw bad("Expected a JSON object");
  // cpus omitted: every core the chosen host(s) offer. memoryMiB omitted: the
  // SDK's Node default, which leaves room for each online CPU's emulator state.
  const { command, args = [], hosts = "auto", peers = [], cpus, memoryMiB = Math.min(2048, limits.maxMemoryMiB), policy, input, env, cwd, user, reserve } = body;
  if (typeof command !== "string" || !command) throw bad("command must be a non-empty string");
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw bad("args must be strings");
  if (hosts !== "auto" && (!Number.isSafeInteger(hosts) || hosts < 1)) throw bad("hosts must be a positive integer or auto");
  if (!Array.isArray(peers) || !peers.every(peer => providerOrigin(peer?.provider))) {
    throw bad("peers must be an array of { provider: HTTP(S) origin }");
  }
  const split = peers.some(peer => peer.cpus !== undefined);
  if (split) {
    if (hosts !== peers.length + 1) throw bad("Explicit CPU grants require a host count spanning the primary and all selected peers");
    if (peers.some(peer => peer.cpus !== undefined && (!Number.isSafeInteger(peer.cpus) || peer.cpus < 1))) {
      throw bad("Each peer CPU grant must be a positive integer");
    }
    if (!Number.isSafeInteger(cpus) || cpus <= peers.reduce((sum, peer) => sum + (peer.cpus ?? 1), 0)) {
      throw bad("Peer CPU grants need an explicit total cpus with at least one CPU left for the primary");
    }
  }
  if (reserve !== undefined) {
    if (!Array.isArray(reserve) || !reserve.length || reserve.length >= limits.maxCpus ||
        reserve.some(r => !r || typeof r.slot !== "string" || !r.slot.length || r.slot.length > 128 ||
          !Number.isSafeInteger(r.cpus) || r.cpus < 1) || new Set(reserve.map(r => r.slot)).size !== reserve.length) {
      throw bad("reserve must name distinct slots with positive CPU counts");
    }
    if (!split || peers.some(p => p.cpus === undefined) ||
        cpus <= [...peers, ...reserve].reduce((sum, p) => sum + p.cpus, 0)) {
      throw bad("Reservations require explicit initial peer CPU grants and a total including the primary and reserved CPUs");
    }
  }
  const least = hosts === "auto" ? 1 : hosts;
  if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < least || cpus > limits.maxCpus)) {
    throw bad(`cpus must be ${least} to ${limits.maxCpus}, or omitted for every available core`);
  }
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || memoryMiB > limits.maxMemoryMiB) {
    throw bad(`memoryMiB must be 64 to ${limits.maxMemoryMiB}`);
  }
  if (policy !== undefined && (typeof policy !== "object" || Array.isArray(policy))) throw bad("policy must be an object");
  if (env !== undefined && (!env || typeof env !== "object" || !Object.values(env).every(value => typeof value === "string"))) {
    throw bad("env values must be strings");
  }
  if (input !== undefined && typeof input !== "string" && typeof input?.base64 !== "string") throw bad("input must be a string or { base64 }");
  if (cwd !== undefined && typeof cwd !== "string") throw bad("cwd must be a string");
  if (user !== undefined && typeof user !== "string" && !Number.isSafeInteger(user)) throw bad("user must be a name or uid");
  try { needsNumaPlacement(policy, { hosts: hosts === "auto" ? (peers.length + 1) : hosts, cpus, memoryMiB }); }
  catch (error) { throw bad(error.message); }
  const selected = peers.map(peer => ({ provider: providerOrigin(peer.provider), ...(split && { cpus: peer.cpus ?? 1 }) }));
  const poolDefaults = body.poolDefaults === true && hosts === 2 && peers.length === 1 && !reserve && policy === undefined;
  return { command, args, cpus, memoryMiB, hosts, peers: selected, ...(reserve && { reserve: reserve.map(({ slot, cpus }) => ({ slot, cpus })) }),
    ...(poolDefaults && { poolDefaults }), policy, input, env, cwd, user };
}

const crossHostCost = "Every guest page written on one host and then used on the other crosses the link, one 64 KiB page at a time. " +
  "On two DGX Sparks over RDMA, measured workloads took 39 to 48 times as long across two hosts as on one.";

const failure = (status, name, message) => new RequestError(status, { name, message });

function unavailable(capability, reason) {
  return new RequestError(503, { name: "FabricUnavailableError", capability, reason,
    message: `Fabric needs ${capability}: ${reason}` });
}

const notTrusted = provider => failure(403, "PeerNotTrusted", `Provider ${provider} is not trusted`);

export function planPlacement(job, limits) {
  const { oneHostCpus = limits.maxCpus, hostName = "this host", trustedPeers = [] } = limits;
  const peers = job.peers ?? [];
  if (new Set(peers.map(p => p.provider)).size !== peers.length) throw bad("Select distinct peer providers");
  if (job.hosts > 1 && peers.length !== job.hosts - 1) throw failure(400, "PeerRequired", "Select one peer origin for each remote host");
  for (const { provider } of peers) {
    if (!trustedPeers.includes(provider)) throw notTrusted(provider);
  }
  const fits = (job.cpus === undefined || job.cpus <= oneHostCpus) && job.memoryMiB <= limits.maxMemoryMiB;
  const size = job.cpus === undefined ? `Every available core and ${job.memoryMiB} MiB`
    : `${job.cpus} vCPU${job.cpus === 1 ? "" : "s"} and ${job.memoryMiB} MiB`;
  if (job.hosts === 1 || (job.hosts === "auto" && fits && !job.policy?.placement)) {
    if (!fits) throw bad(`${size} do not fit on ${hostName} (${oneHostCpus} cores); ask for hosts: 2 or "auto"`);
    const limited = limits.hostCores > oneHostCpus && limits.kernelCpuLimit === oneHostCpus
      ? ` This kernel brings up at most ${limits.kernelCpuLimit} CPUs, so it uses ${oneHostCpus} of the host's ${limits.hostCores} cores.` : "";
    return { requested: job.hosts, hosts: 1, reason: job.cpus === undefined
      ? `The guest gets ${limits.hostCores > oneHostCpus ? oneHostCpus : `all ${oneHostCpus}`} cores of ${hostName}, and every page stays local.${limited}`
      : `${size} fit on ${hostName} (${oneHostCpus} cores), so the whole guest runs there and every page stays local.` };
  }
  const cannotFit = `${size} do not fit on ${hostName} (${oneHostCpus} cores)`;
  if (!peers.length) throw failure(400, "PeerRequired", job.hosts === 2 ? "hosts: 2 needs one peer origin" : `${cannotFit}; name one peer origin`);
  if (peers.length > 1) {
    return { requested: job.hosts, hosts: peers.length + 1, reason: "One coherent guest spans the selected providers." };
  }
  if (job.hosts === 2 || (job.hosts === "auto" && job.policy?.placement)) {
    return { requested: job.hosts, hosts: 2, reason: job.hosts === "auto"
      ? "Learned wake-up placement requires a coherent guest across members." : "Two hosts were requested, so one coherent guest spans both.",
      ...(fits && job.cpus !== undefined && { advisory: `${size} would fit on ${hostName} alone. ${crossHostCost}` }) };
  }
  return { requested: "auto", hosts: 2, reason: `${cannotFit}, so one coherent guest spans two hosts.`,
    advisory: `${crossHostCost} Work that splits into independent jobs usually finishes sooner as separate one-host runs.` };
}

function leaseRequest(body) {
  const { role, cpus, memoryMiB, kernelDigest, policy, primary, ttlMs, placementMembers, lateAdmission } = body ?? {};
  if (role !== "secondary" || (cpus !== "available" && (!Number.isSafeInteger(cpus) || cpus < 1)) ||
      !Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || typeof kernelDigest !== "string" ||
      !providerOrigin(primary) || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(Date.now() + ttlMs) ||
      !policy || typeof policy !== "object" || Array.isArray(policy)) throw bad("Invalid secondary lease request");
  try {
    if (placementMembers !== undefined && (!policy.placement || !Number.isSafeInteger(placementMembers))) throw bad("Invalid placement member count");
    needsNumaPlacement(policy, { hosts: placementMembers, memoryMiB });
    if (lateAdmission !== undefined && lateAdmission !== true) throw bad("Invalid late admission request");
    return { cpus, memoryMiB, kernelDigest, placementMembers, lateAdmission, poolDefaults: body.poolDefaults === true, policy: normalizePolicy(policy), primary: providerOrigin(primary), ttlMs };
  } catch (error) { throw bad(error.message); }
}

function requirePolicy(capabilities, policy = {}) {
  for (const capability of requiredCapabilities(policy, capabilities)) {
    if (!capabilities[capability]?.available) throw unavailable(capability, capabilities[capability]?.reason ?? "unavailable");
  }
}

const isLeaseId = value => typeof value === "string" && /^[\da-f-]{36}$/i.test(value);

function leaseResponse(body, cpus, memoryMiB) {
  const { lease, expiresAt, grant, host, links, coordination } = body ?? {};
  if (!isLeaseId(lease) || !Number.isSafeInteger(expiresAt) ||
      typeof host !== "string" || !grant || !Number.isSafeInteger(grant.cpus) || grant.cpus < 1 ||
      (cpus !== "available" && grant.cpus !== cpus) || grant.memoryMiB !== memoryMiB || !validLinks(links) ||
      typeof coordination?.host !== "string" || !coordination.host ||
      !Number.isInteger(coordination.port) || coordination.port < 1 || coordination.port > 65535) {
    throw unavailable("peer", "the peer returned an invalid lease");
  }
  return { lease, grant, host, links, coordination, lz4: body.lz4 === true, poolDefaults: body.poolDefaults === true,
    rawDirectDefaults: body.rawDirectDefaults === true, memory64Residency: body.memory64Residency === true, maxResidencyMembers: body.maxResidencyMembers };
}

export function createComputeServer({ token, startJob, capabilities, limits, allowOrigins = [], tls, log = () => {},
  host = {}, origin, trustedPeers = [], peerKey, learn = false, coordination = () => undefined }) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("An execution provider needs a bearer token of at least 16 characters");
  const expected = digest(`Bearer ${token}`);
  trustedPeers = [...new Set(trustedPeers.map(value => {
    const peer = providerOrigin(value);
    if (!peer) throw new TypeError(`Expected an HTTP(S) peer origin, got ${value}`);
    return peer;
  }))];
  if (trustedPeers.length && !peerKey) throw new TypeError("Trusted peers need a shared peer key");
  if (origin !== undefined && !providerOrigin(origin)) throw new TypeError("Expected an HTTP(S) provider origin");
  const active = new Map();
  const config = { maxCpus: 4, maxMemoryMiB: 2048, concurrency: 1, maxSeconds: 3600, hosts: 1, ...limits };
  const hostName = host.name ?? config.hostName ?? "this host";
  const kernel = host.kernel ?? { digest: null, cpuLimit: config.kernelCpuLimit ?? config.maxCpus };
  const maxGuestCpus = Math.min(config.maxCpus, kernel.cpuLimit ?? config.maxCpus);
  const usableCores = Math.min(config.oneHostCpus ?? maxGuestCpus, host.cores ?? maxGuestCpus, maxGuestCpus);
  const localCapabilities = host.capabilities ?? {};
  const links = host.links ?? (() => []);
  let closing = false;
  const busy = () => closing || active.size >= config.concurrency;
  const freeCores = () => busy() ? 0 : Math.max(0, usableCores - [...active.values()].reduce((sum, slot) => sum + slot.cpus, 0));

  function ownOrigin() {
    if (origin) return providerOrigin(origin);
    const { address, port } = server.address();
    const host = address.includes(":") ? `[${address}]` : address;
    return new URL(`${tls ? "https" : "http"}://${host}:${port}`).origin;
  }

  function cors(request, response) {
    const origin = request.headers.origin;
    if (origin && (allowOrigins.includes("*") || allowOrigins.includes(origin))) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "origin");
      response.setHeader("access-control-allow-headers", "authorization, content-type");
      response.setHeader("access-control-allow-methods", "GET, POST, DELETE");
      response.setHeader("access-control-max-age", "600");
    }
  }

  function reply(response, status, body) {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  }

  async function handleLease(request, response, id) {
    const body = await readBody(request, 64 * 1024);
    if (!authenticatePeer(peerKey, request.headers, body)) {
      throw failure(401, "Unauthorized", "A valid peer signature and timestamp are required");
    }
    if (request.method === "DELETE") {
      if (body.length) throw bad("DELETE requires an empty body");
      active.get(id)?.lease?.cancel();
      response.writeHead(204).end();
      return;
    }

    const job = leaseRequest(parseJson(body));
    if (!trustedPeers.includes(job.primary) || job.primary === ownOrigin()) throw notTrusted(job.primary);
    const endpoint = coordination();
    const width = placementCapacity(kernel, job.memoryMiB, job.policy?.placement);
    if (job.policy.placement && (job.placementMembers ?? 2) > width) {
      throw unavailable(placementCapability(job.policy.placement), `this peer supports ${width} placement members at ${job.memoryMiB} MiB`);
    }
    if (job.lateAdmission && !kernel.cpuHotplug) throw unavailable("cpuHotplug", "this peer cannot join a running guest");
    requirePolicy(localCapabilities, job.policy);
    if (!endpoint) throw unavailable("peer", "the coordination listener is unavailable");
    if (job.kernelDigest !== kernel.digest) throw failure(412, "KernelMismatch", "The providers use different guest kernels");
    if (job.memoryMiB > config.maxMemoryMiB) throw failure(422, "InsufficientMemory", "The guest exceeds this provider's memory limit");

    const availableLinks = await links();
    if (busy()) throw failure(409, "Busy", "This provider has no free job slots");
    const available = freeCores();
    const cpus = job.cpus === "available" ? available : job.cpus;
    if (cpus < 1 || cpus > available) throw failure(422, "InsufficientCores", `This provider has ${available} free cores`);
    const lease = randomUUID();
    const expiresAt = Date.now() + job.ttlMs;
    const grant = { cpus, memoryMiB: job.memoryMiB };
    const placement = { lease, expiresAt, grant, host: hostName, links: availableLinks, coordination: endpoint,
      ...(job.poolDefaults && { poolDefaults: true, rawDirectDefaults: true, memory64Residency: kernel.memory64Residency,
        maxResidencyMembers: placementCapacity(kernel, job.memoryMiB, "residency") }),
      ...(job.lateAdmission && { lateAdmission: true }), ...(job.policy.placement === "residency" ? { maxResidencyMembers: width, memory64Residency: kernel.memory64Residency } : job.policy.placement && { learnedPlacement: true, ...(job.policy.placement === "shadow" && { shadowPlacement: true }), maxPlacementMembers: width }), ...(localCapabilities.lz4?.available && { lz4: true }) };
    active.set(lease, { cpus, placement, policy: job.policy, lease: createLease({ expiresAt, onRelease: () => active.delete(lease) }) });
    reply(response, 201, placement);
  }

  async function handle(request, response) {
    cors(request, response);
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const { pathname } = new URL(request.url, "http://provider");
    const leaseId = /^\/v1\/leases\/([\da-f-]{36})$/i.exec(pathname)?.[1];
    if ((request.method === "POST" && pathname === "/v1/leases") || (request.method === "DELETE" && leaseId)) {
      return handleLease(request, response, leaseId);
    }
    const supplied = digest(String(request.headers.authorization ?? ""));
    if (!timingSafeEqual(supplied, expected)) {
      response.setHeader("www-authenticate", "Bearer");
      return reply(response, 401, { error: { name: "Unauthorized", message: "A valid bearer token is required" } });
    }
    if (request.method === "GET" && pathname === "/v1/capabilities") {
      return reply(response, 200, { ...await capabilities(), limits: config, active: active.size, freeCores: freeCores() });
    }
    if (request.method === "GET" && pathname === "/v1/advert") {
      const availableLinks = await links();
      return reply(response, 200, { api: 1, memberGroups: true, peerCpuGrants: true, maxGuestCpus,
        lz4: Boolean(localCapabilities.lz4?.available), host: hostName, platform: host.platform ?? process.platform, hardwareModel: localCapabilities.hardwareModel,
        cores: host.cores ?? config.hostCores ?? usableCores, freeCores: freeCores(), maxGuestMemoryMiB: config.maxMemoryMiB,
        kernel, roles: (localCapabilities.coherentPaging ?? localCapabilities.userfaultfd)?.available ? ["primary", "secondary"] : ["primary"],
        links: availableLinks, trustedPeers, active: active.size });
    }
    const cancellationId = /^\/v1\/runs\/([\da-f-]{36})$/i.exec(pathname)?.[1];
    if (request.method === "DELETE" && cancellationId) {
      active.get(cancellationId)?.controller?.abort(new DOMException("The client cancelled the job", "AbortError"));
      response.writeHead(204).end();
      return;
    }
    const runId = /^\/v1\/runs\/([\da-f-]{36})\/members$/i.exec(pathname)?.[1];
    if (request.method === "POST" && runId) {
      const body = parseJson(await readBody(request, 4096));
      const run = active.get(runId);
      if (!run?.controller) throw failure(404, "RunNotFound", "This run is not active on the provider");
      if (!run.addMember) throw failure(409, "MembershipUnavailable", "This guest is not accepting members");
      return reply(response, 200, await run.addMember(body));
    }
    if (request.method !== "POST" || pathname !== "/v1/runs") {
      return reply(response, 404, { error: { name: "NotFound", message: `${request.method} ${pathname} is not an endpoint` } });
    }

    const job = validateJob(parseJson(await readBody(request)), { ...config, maxCpus: maxGuestCpus });
    if (job.reserve && !kernel.cpuHotplug) throw unavailable("cpuHotplug", "this kernel cannot online reserved guest CPUs");
    const memberCount = job.peers.length + 1 + (job.reserve?.length ?? 0);
    if (job.policy?.placement && memberCount > placementCapacity(kernel, job.memoryMiB, job.policy?.placement)) {
      throw unavailable(placementCapability(job.policy.placement), `this provider supports ${placementCapacity(kernel, job.memoryMiB, job.policy?.placement)} placement members at ${job.memoryMiB} MiB`);
    }
    const plan = planPlacement(job, { ...config, oneHostCpus: usableCores, hostName, trustedPeers });
    if (learn && plan.hosts > 1) job.policy = { ownership: "logistic", ...job.policy };
    const provider = ownOrigin();
    const secondaries = plan.hosts > 1 ? job.peers.map(p => p.provider) : [];
    if (secondaries.includes(provider)) throw notTrusted(provider);
    if (busy()) {
      response.setHeader("retry-after", "5");
      throw failure(429, "Busy", `This provider runs ${config.concurrency} job(s) at a time`);
    }

    const available = freeCores();
    const reservedCpus = job.reserve?.reduce((sum, member) => sum + member.cpus, 0) ?? 0;
    let cpus = job.cpus ?? available;
    let primaryCpus = cpus;
    if (secondaries.length && job.cpus !== undefined) {
      primaryCpus = job.peers[0].cpus !== undefined
        ? cpus - reservedCpus - job.peers.reduce((sum, peer) => sum + peer.cpus, 0)
        : Math.min(available, Math.ceil(cpus / plan.hosts));
    }
    function requireGuestMemory(grants) {
      if ((!job.policy?.placement && !job.reserve) || !kernel.memoryShape) return;
      if (job.reserve) grants = job.policy?.placement ? [...grants, ...job.reserve.map(r => r.cpus)] : [cpus];
      const minMiB = minimumFabricMemoryMiB(kernel.memoryShape, grants);
      if (job.memoryMiB < minMiB) throw unavailable(job.policy?.placement ? placementCapability(job.policy.placement) : "cpuHotplug", `CPU grants ${grants.join(", ")} need at least ${minMiB} MiB for this kernel`);
    }
    if (primaryCpus < 1 || primaryCpus > available) throw failure(429, "Busy", `This provider has ${available} free cores`);
    if (secondaries.length && job.peers[0].cpus !== undefined) requireGuestMemory([primaryCpus, ...job.peers.map(p => p.cpus)]);
    const leases = [];
    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(new DOMException(`Job exceeded ${config.maxSeconds} s`, "TimeoutError")),
      config.maxSeconds * 1000);
    const slot = { cpus: primaryCpus, controller };
    active.set(id, slot);
    let heartbeat, outcome;
    const joins = new Set();
    const release = async ({ provider, lease }) => {
      try {
        const released = await requestLease(provider, peerKey, "DELETE", `/v1/leases/${lease}`);
        if (!released.ok) log(`lease ${lease} release returned HTTP ${released.status}`);
        await released.body?.cancel();
      } catch (error) { log(`lease ${lease} release failed: ${error.message}`); }
    };
    const cleanup = async () => {
      clearTimeout(timer);
      clearInterval(heartbeat);
      slot.addMember = undefined;
      await Promise.allSettled([...joins]);
      await Promise.all(leases.map(release));
      active.delete(id);
    };

    async function admit(secondary, wanted, localLinks, leaseList, late) {
      let admitted, body;
      try {
        admitted = await requestLease(secondary, peerKey, "POST", "/v1/leases", JSON.stringify({
          role: "secondary", cpus: wanted, memoryMiB: job.memoryMiB, kernelDigest: kernel.digest,
          ...(job.poolDefaults && { poolDefaults: true }), ...(job.policy?.placement && { placementMembers: memberCount }), ...(late && { lateAdmission: true }),
          policy: job.policy ?? {}, primary: provider, ttlMs: leaseTtlMs,
        }));
        body = await admitted.json();
      } catch (error) { throw unavailable("peer", `admission at ${secondary} failed: ${error.message}`); }
      if (admitted.status !== 201) {
        const error = body?.error ?? unavailable("peer", "the peer refused admission").error;
        const capacity = (admitted.status === 409 && error.name === "Busy") ||
          (admitted.status === 422 && ["InsufficientCores", "InsufficientMemory"].includes(error.name));
        throw new RequestError(admitted.status, error, capacity ? secondary : undefined);
      }
      if (isLeaseId(body?.lease)) leaseList.push({ provider: secondary, lease: body.lease });
      const remote = leaseResponse(body, wanted, job.memoryMiB);
      if (late && body.lateAdmission !== true) throw unavailable("cpuHotplug", "the peer does not support late membership");
      if (job.policy?.placement && memberCount > placementCapacity({ ...kernel, learnedPlacement: body.learnedPlacement, shadowPlacement: body.shadowPlacement,
        maxPlacementMembers: body.maxPlacementMembers ?? 8, maxResidencyMembers: body.maxResidencyMembers,
        memory64Residency: body.memory64Residency }, job.memoryMiB, job.policy.placement)) {
        throw unavailable(placementCapability(job.policy.placement), `peer ${secondary} did not confirm the requested placement`);
      }
      return { ...remote, provider: secondary, cpus: remote.grant.cpus, pair: pairLinks(localLinks, remote.links) };
    }

    const disconnect = () => {
      if (!response.writableFinished) controller.abort(new DOMException("The client disconnected", "AbortError"));
    };
    response.once("close", disconnect);
    if (response.destroyed) disconnect();
    const started = Date.now();
    const send = event => {
      if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(event)}\n`);
    };
    try {
      const admittedPeers = [];
      if (secondaries.length) {
        if (maxGuestCpus < plan.hosts) throw unavailable("hosts", "the guest CPU limit leaves a host without a vCPU");
        requirePolicy(localCapabilities, job.policy ?? {});
        const localLinks = await links();
        let remaining = cpus - primaryCpus;
        for (const [index, secondary] of secondaries.entries()) {
          signal.throwIfAborted();
          const wanted = job.peers[index].cpus ??
            (job.cpus === undefined ? "available" : Math.ceil(remaining / (secondaries.length - index)));
          const peer = await admit(secondary, wanted, localLinks, leases, false);
          admittedPeers.push(peer);
          remaining -= peer.cpus;
        }
        if (job.policy?.compression === undefined && localCapabilities.lz4?.available && admittedPeers.every(p => p.lz4)) {
          job.policy = { ...job.policy, compression: "lz4" };
        }
        if (job.cpus === undefined) {
          const grants = [primaryCpus, ...admittedPeers.map(p => p.cpus)];
          cpus = Math.min(maxGuestCpus, grants.reduce((n, grant) => n + grant, 0));
          const split = grants.map(() => 0);
          let allocated = 0;
          while (allocated < cpus) for (const [i, grant] of grants.entries()) {
            if (split[i] < grant && allocated < cpus) { ++split[i]; ++allocated; }
          }
          primaryCpus = split[0];
          admittedPeers.forEach((peer, i) => { peer.cpus = split[i + 1]; });
        }
        const grants = [primaryCpus, ...admittedPeers.map(peer => peer.cpus)];
        requireGuestMemory(grants);
        const peer = admittedPeers[0];
        if (job.poolDefaults && peer.poolDefaults && directRdmaPair(peer.pair)) {
          // NUMA is part of the persistent page model identity.
          const fits = !learn && placementCapacity(kernel, job.memoryMiB, "residency") >= 2 &&
            placementCapacity({ ...kernel, maxResidencyMembers: peer.maxResidencyMembers, memory64Residency: peer.memory64Residency }, job.memoryMiB, "residency") >= 2 &&
            kernel.memoryShape &&
            job.memoryMiB >= minimumFabricMemoryMiB(kernel.memoryShape, grants);
          // An older peer keeps the pages compressed, so it gets the settings it knows.
          job.directRdmaDefaults = (fits ? "residency" : "hold") + (peer.rawDirectDefaults ? "-raw" : "");
        }
        plan.providers = [{ provider, host: hostName, role: "primary", cpus: primaryCpus },
          ...admittedPeers.map(({ provider, host, cpus, lease }) => ({ provider, host, role: "secondary", cpus, lease }))];
      } else {
        if (job.cpus === undefined && cpus < usableCores) {
          plan.reason = `The guest gets ${cpus} free cores of ${hostName}, and every page stays local.`;
        }
        plan.providers = [{ provider, host: hostName, role: "primary", cpus }];
      }
      slot.cpus = primaryCpus;
      signal.throwIfAborted();
      response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      log(`job ${id} accepted: ${job.command} hosts=${plan.hosts} cpus=${cpus} memoryMiB=${job.memoryMiB}`);
      send({ type: "accepted", id });
      send({ type: "plan", plan });
      heartbeat = setInterval(() => send({ type: "heartbeat" }), config.heartbeatMs ?? 15_000);
      const occupied = new Map();
      const registerMembership = control => {
        if (!job.reserve || !control) { slot.addMember = undefined; return; }
        slot.addMember = body => {
          const name = body?.slot, secondary = providerOrigin(body?.provider);
          const entry = job.reserve.find(r => r.slot === name);
          if (!entry || !secondary) throw bad("Expected a reserved slot and peer origin");
          if (!trustedPeers.includes(secondary) || secondary === provider) throw notTrusted(secondary);
          const previous = occupied.get(name);
          const retry = previous?.phase === "partial" && previous.provider === secondary;
          if (!retry && (previous || secondaries.includes(secondary) ||
              [...occupied.values()].some(member => member.provider === secondary))) {
            throw failure(409, "MemberConflict", "The slot or provider is already in use");
          }
          const acquired = [];
          occupied.set(name, { provider: secondary, phase: "joining" });
          const join = (async () => {
            try {
              signal.throwIfAborted();
              const peer = !retry && await admit(secondary, entry.cpus, await links(), acquired, true);
              signal.throwIfAborted();
              if (!slot.addMember) throw failure(409, "MembershipUnavailable", "Guest is stopping");
              const member = await control(name, peer || undefined);
              leases.push(...acquired);
              occupied.set(name, { provider: secondary, phase: "online" });
              plan.providers.push({ provider: secondary, role: "secondary", slot: name, cpus: entry.cpus, host: member.identity });
              plan.hosts = plan.providers.length;
              plan.reason = "A trusted provider joined a reserved CPU slot.";
              return member;
            } catch (error) {
              if (error.memberActive || retry) {
                leases.push(...acquired);
                occupied.set(name, { provider: secondary, phase: "partial" });
                throw new RequestError(409, { ...serialize(error), memberActive: true, member: error.member });
              }
              await Promise.all(acquired.map(release));
              occupied.delete(name);
              throw error;
            }
          })();
          joins.add(join);
          return join.finally(() => joins.delete(join));
        };
      };
      const result = await startJob({ ...job, hosts: plan.hosts, cpus, primaryCpus }, { id, signal, onEvent: send,
        peer: admittedPeers[0], peers: admittedPeers, ...(job.reserve && { registerMembership }) });
      if (result?.placement) {
        const { kind, paging, attempts } = result.placement.transport ?? {};
        result.placement.decision = { ...plan, ...(attempts && { transport: { selected: kind, paging, attempts } }) };
      }
      outcome = { type: "result", result };
      log(`job ${id} finished in ${Date.now() - started} ms, exit ${result.exitCode}`);
    } catch (error) {
      if (!response.headersSent) throw error;
      outcome = { type: "error", error: serialize(error) };
      log(`job ${id} failed after ${Date.now() - started} ms: ${error?.name}: ${error?.message}`);
    } finally {
      await cleanup();
    }
    send(outcome);
    response.end();
  }

  const listener = (request, response) => handle(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.end(); return; }
    reply(response, error instanceof RequestError ? error.status : 500,
      { error: error instanceof RequestError ? error.error : serialize(error),
        ...(error instanceof RequestError && error.refusedProvider && { refusedProvider: error.refusedProvider }) });
  });
  const server = tls ? createHttpsServer(tls, listener) : createHttpServer(listener);
  server.active = active;
  server.joinLease = id => {
    const slot = active.get(id);
    const joined = slot?.lease?.join();
    if (joined) return { ...joined, ...slot.placement, policy: slot.policy };
  };
  server.cancelJobs = () => {
    closing = true;
    for (const { controller, lease } of active.values()) {
      controller?.abort(new DOMException("Provider is shutting down", "AbortError"));
      lease?.cancel();
    }
  };
  return server;
}

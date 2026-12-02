// HTTP front of an execution provider: authenticates, validates and admits
// jobs, streams their events as NDJSON and cancels a job whose client goes
// away. What a job does is the caller's `startJob`; scripts/fabric-serve.mjs
// runs each one in its own process through the federated machine.
//   GET  /v1/capabilities  -> JSON
//   POST /v1/runs          -> NDJSON: accepted, boot, booted, exec, stop, then result or error
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

const maxBody = 16 * 1048576;

class RequestError extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

function digest(value) {
  return createHash("sha256").update(value).digest();
}

/** An error as JSON that keeps its name, code and unavailable capability. */
export function serialize(error) {
  return { name: error?.name ?? "Error", message: String(error?.message ?? error),
    ...(error?.code !== undefined && { code: error.code }),
    ...(error?.capability !== undefined && { capability: error.capability, reason: error.reason }) };
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBody) throw new RequestError(413, { name: "TooLarge", message: `Request body exceeds ${maxBody} bytes` });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, { name: "BadRequest", message: "Request body is not JSON" }); }
}

const bad = message => new RequestError(400, { name: "BadRequest", message });

/** Validate a run request against this provider's limits. */
export function validateJob(body, limits) {
  if (!body || typeof body !== "object") throw bad("Expected a JSON object");
  // cpus omitted: every core the chosen host(s) offer. memoryMiB omitted: the
  // SDK's Node default, which leaves room for each online CPU's emulator state.
  const { command, args = [], hosts = "auto", cpus, memoryMiB = Math.min(2048, limits.maxMemoryMiB), policy, input, env, cwd, user } = body;
  if (typeof command !== "string" || !command) throw bad("command must be a non-empty string");
  if (!Array.isArray(args) || !args.every(arg => typeof arg === "string")) throw bad("args must be strings");
  if (hosts !== 1 && hosts !== 2 && hosts !== "auto") throw bad('hosts must be 1, 2 or "auto"');
  const least = hosts === 2 ? 2 : 1;
  if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < least || cpus > limits.maxCpus)) {
    throw bad(`cpus must be ${least} to ${limits.maxCpus}, or omitted for every available core`);
  }
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || memoryMiB > limits.maxMemoryMiB) {
    throw bad(`memoryMiB must be 64 to ${limits.maxMemoryMiB}`);
  }
  if (policy !== undefined && (typeof policy !== "object" || Array.isArray(policy))) throw bad("policy must be an object");
  if (env !== undefined && (typeof env !== "object" || !Object.values(env).every(value => typeof value === "string"))) {
    throw bad("env values must be strings");
  }
  if (input !== undefined && typeof input !== "string" && typeof input?.base64 !== "string") throw bad("input must be a string or { base64 }");
  if (cwd !== undefined && typeof cwd !== "string") throw bad("cwd must be a string");
  if (user !== undefined && typeof user !== "string" && !Number.isSafeInteger(user)) throw bad("user must be a name or uid");
  return { command, args, cpus, memoryMiB, hosts, policy, input, env, cwd, user };
}

// What a user should know before a guest spans two hosts.
const crossHostCost = "Every guest page written on one host and then used on the other crosses the link, one 64 KiB page at a time. " +
  "On two DGX Sparks over RDMA, measured workloads took 39 to 48 times as long across two hosts as on one.";

/**
 * Decide where a validated job runs, in words a user can read before it starts.
 * One host whenever the guest fits; two only when asked, or when it does not fit.
 *   limits: { oneHostCpus, hostCores, kernelCpuLimit, maxMemoryMiB, hosts: 1 | 2, peerReason, hostName }
 *   (oneHostCpus is what one guest can use here: the host's cores, capped by
 *   the kernel's CPU limit.)
 * Returns { requested, hosts, reason, advisory? } or throws a RequestError.
 */
export function planPlacement(job, limits) {
  const { oneHostCpus = limits.maxCpus, hostName = "this host" } = limits;
  const fits = (job.cpus === undefined || job.cpus <= oneHostCpus) && job.memoryMiB <= limits.maxMemoryMiB;
  const size = job.cpus === undefined ? `Every available core and ${job.memoryMiB} MiB`
    : `${job.cpus} vCPU${job.cpus === 1 ? "" : "s"} and ${job.memoryMiB} MiB`;
  const unavailable = reason => new RequestError(503, { name: "FabricUnavailableError", capability: "peer", reason,
    message: `Fabric needs peer: ${reason}` });
  const peerReason = limits.peerReason ?? "this provider has no secondary host configured";
  if (job.hosts === 1 || (job.hosts === "auto" && fits)) {
    if (!fits) throw bad(`${size} do not fit on ${hostName} (${oneHostCpus} cores); ask for hosts: 2 or "auto"`);
    const limited = limits.hostCores > oneHostCpus
      ? ` This kernel brings up at most ${limits.kernelCpuLimit} CPUs, so it uses ${oneHostCpus} of the host's ${limits.hostCores} cores.` : "";
    return { requested: job.hosts, hosts: 1, reason: job.cpus === undefined
      ? `The guest gets ${limits.hostCores > oneHostCpus ? oneHostCpus : `all ${oneHostCpus}`} cores of ${hostName}, and every page stays local.${limited}`
      : `${size} fit on ${hostName} (${oneHostCpus} cores), so the whole guest runs there and every page stays local.` };
  }
  if (limits.hosts < 2) {
    throw unavailable(job.hosts === 2 ? peerReason : `${size} do not fit on ${hostName} (${oneHostCpus} cores) and ${peerReason}`);
  }
  // A guest across both hosts gets every core they offer, unless the kernel
  // brings up fewer; then it gets the kernel's limit, split between them.
  const kernelCaps = job.cpus === undefined && limits.kernelCpuLimit !== undefined && limits.kernelCpuLimit < 2 * (limits.hostCores ?? oneHostCpus);
  const both = kernelCaps
    ? { cpus: limits.kernelCpuLimit, note: ` This kernel brings up at most ${limits.kernelCpuLimit} CPUs, so the guest gets ${limits.kernelCpuLimit} vCPUs split between them.` }
    : { note: job.cpus === undefined ? ", with every core they offer (counted when they connect)." : "." };
  if (job.hosts === 2) {
    return { requested: 2, hosts: 2, ...(both.cpus && { cpus: both.cpus }),
      reason: `Two hosts were requested, so one coherent guest spans both${kernelCaps ? "." : ""}${both.note}`,
      ...(fits && job.cpus !== undefined && { advisory: `${size} would fit on ${hostName} alone. ${crossHostCost}` }) };
  }
  return { requested: "auto", hosts: 2,
    reason: `${size} do not fit on ${hostName} (${oneHostCpus} cores), so one coherent guest spans two hosts.`,
    advisory: `${crossHostCost} Work that splits into independent jobs usually finishes sooner as separate one-host runs.` };
}

/**
 * createComputeServer({ token, startJob, capabilities, limits, allowOrigins, tls })
 *   startJob(job, { id, signal, onEvent }) -> Promise<result>
 *   capabilities() -> JSON-serializable description of what this provider offers
 *   limits: { maxCpus, oneHostCpus, maxMemoryMiB, concurrency, maxSeconds, hosts: 1 | 2, peerReason, hostName, heartbeatMs }
 * Returns a node:http(s) Server; call listen() on it.
 */
export function createComputeServer({ token, startJob, capabilities, limits, allowOrigins = [], tls, log = () => {} }) {
  if (typeof token !== "string" || token.length < 16) throw new TypeError("An execution provider needs a bearer token of at least 16 characters");
  const expected = digest(`Bearer ${token}`);
  const active = new Map();
  const config = { maxCpus: 4, maxMemoryMiB: 2048, concurrency: 1, maxSeconds: 3600, hosts: 1, ...limits };

  function cors(request, response) {
    const origin = request.headers.origin;
    if (origin && (allowOrigins.includes("*") || allowOrigins.includes(origin))) {
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "origin");
      response.setHeader("access-control-allow-headers", "authorization, content-type");
      response.setHeader("access-control-allow-methods", "GET, POST");
      response.setHeader("access-control-max-age", "600");
    }
  }

  function reply(response, status, body) {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  }

  async function handle(request, response) {
    cors(request, response);
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    const supplied = digest(String(request.headers.authorization ?? ""));
    if (!timingSafeEqual(supplied, expected)) {
      response.setHeader("www-authenticate", "Bearer");
      return reply(response, 401, { error: { name: "Unauthorized", message: "A valid bearer token is required" } });
    }
    const { pathname } = new URL(request.url, "http://provider");
    if (request.method === "GET" && pathname === "/v1/capabilities") {
      return reply(response, 200, { ...await capabilities(), limits: config, active: active.size });
    }
    if (request.method !== "POST" || pathname !== "/v1/runs") {
      return reply(response, 404, { error: { name: "NotFound", message: `${request.method} ${pathname} is not an endpoint` } });
    }
    const job = validateJob(await readJson(request), config);
    const plan = planPlacement(job, config);
    job.hosts = plan.hosts;
    if (plan.cpus !== undefined) job.cpus = plan.cpus;
    if (active.size >= config.concurrency) {
      response.setHeader("retry-after", "5");
      throw new RequestError(429, { name: "Busy", message: `This provider runs ${config.concurrency} job(s) at a time` });
    }
    const id = randomUUID();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException(`Job exceeded ${config.maxSeconds} s`, "TimeoutError")),
      config.maxSeconds * 1000);
    active.set(id, controller);
    response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const send = event => { if (!response.writableEnded) response.write(`${JSON.stringify(event)}\n`); };
    // A client that disconnects cancels its job, which releases the guest.
    response.on("close", () => {
      if (!response.writableFinished) controller.abort(new DOMException("The client disconnected", "AbortError"));
    });
    log(`job ${id} accepted: ${job.command} hosts=${job.hosts} cpus=${job.cpus} memoryMiB=${job.memoryMiB}`);
    send({ type: "accepted", id });
    // Where the job runs and why, before anything boots.
    send({ type: "plan", plan });
    // A command can run silently for minutes; HTTP clients drop idle bodies
    // (Node's fetch after 300 s), so keep the stream moving.
    const heartbeat = setInterval(() => send({ type: "heartbeat" }), config.heartbeatMs ?? 15_000);
    const started = Date.now();
    try {
      const result = await startJob(job, { id, signal: controller.signal, onEvent: send });
      if (result?.placement) result.placement.decision = plan;
      send({ type: "result", result });
      log(`job ${id} finished in ${Date.now() - started} ms, exit ${result.exitCode}`);
    } catch (error) {
      send({ type: "error", error: serialize(error) });
      log(`job ${id} failed after ${Date.now() - started} ms: ${error?.name}: ${error?.message}`);
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      active.delete(id);
      response.end();
    }
  }

  const listener = (request, response) => handle(request, response).catch(error => {
    if (response.headersSent) { response.end(); return; }
    reply(response, error instanceof RequestError ? error.status : 500,
      { error: error instanceof RequestError ? error.error : serialize(error) });
  });
  const server = tls ? createHttpsServer(tls, listener) : createHttpServer(listener);
  server.active = active;
  return server;
}

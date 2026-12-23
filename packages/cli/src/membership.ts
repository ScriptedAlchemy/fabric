import { gpuReservation, hasGb10, hostPressure, readPressure } from "./host-pressure.ts";
import { hostCpuSampler, idleCores } from "./host-cpu.ts";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv4 } from "node:net";
import type { Server } from "node:net";
import { availableParallelism, homedir, networkInterfaces, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { servePeerApplicationHost } from "@fabric/application/peer";
import { maxUpdateDrainMs } from "@fabric/contract/update";
import type { StartPeerApplication } from "@fabric/application/peer";
import type { ApplicationHost } from "@fabric/application/types";
import { peerOperation } from "@fabric/contract/peer";
import { field } from "@fabric/contract/wire";
import { guestArchitecture, guestRootBuilder, machineStoreAt, parseJobId, parseMountGrant, parseProviderCapabilities, parseSha256 } from "@fabric/contract";
import type { ProviderId, ProviderView } from "@fabric/contract";
import type { Membership } from "./fleet-selection.ts";
import { FabricUnavailableError } from "@fabric/guest/errors";
import { hostIdentity } from "@fabric/provider/host-identity";
import type { GuestExecutionContext, GuestExecutionJob, GuestExecutionResult } from "@fabric/provider/job-server";
import { maxProviderLinks, membershipBodyLimit, membershipName, membershipOrigin, membershipProviderId, membershipWire, wasmGuestMaximumMiB } from "@fabric/contract/membership";
import type { Enrollment, GrantScope, ProviderAddress, RoceProbe } from "@fabric/contract/membership";
import { MembershipHttpError, pinnedRequest, PinnedRequestDispatched, readMembershipBody } from "@fabric/contract/membership-tls";
import { declaredLinks, hostLinks, interfaceSpeedMbps, selectTransports, sharesIpv4Subnet, transportProbeBudgetMs } from "@fabric/contract/transports";
import type { LinkInterface, MeasuredTransport } from "@fabric/contract/transports";
import { announceProvider } from "@fabric/client/discovery-announcement";
import { redeemInvite, membershipClient } from "@fabric/client/discovery-enrollment";
import { providerIdentity as providerNameAndId } from "@fabric/client/discovery-registry";
import { openPeerMount } from "@fabric/client/peer-mount";
import { createFilesystemPayloadAccumulator, filesystemFromOperations } from "@fabric/client/filesystem-client";
import { PeerSessions } from "@fabric/peer";
import type { PeerHandler } from "@fabric/peer";
import { publishPeerReleases } from "@fabric/provider/peer-releases";
import { createFileExports } from "@fabric/provider/file-exports";
import { computeMembership, membershipResponse, requestDocument } from "@fabric/provider/membership-service";
import { LocalMemberScopes, MemberStore, MembershipError } from "@fabric/provider/membership-store";
import { fabricHome, privateRead, privateWrite, providerIdentity } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { addHeld, nativeVmUnsupported, nothingHeld, wasmUnsupported } from "@fabric/provider/job-server";
import { defaultMemoryFloorMiB, hostMemorySampler } from "@fabric/provider/host-memory";
import { createWorkspaceServer } from "@fabric/provider/workspace-provider";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { imagePeers } from "@fabric/provider/image-layer-store";
import { machineStore } from "@fabric/provider/machine-store";
import { detectRdma, listenRdmaProbes, probeTransports } from "@fabric/guest/rdma";
import { limitGuestConnections } from "@fabric/guest/connection-gate";
import { DiskBackingError } from "@fabric/guest/disk-backing";
import { openWorkDisks, WorkDiskUnsupported } from "@fabric/guest/work-disk";
import type { RdmaHelper } from "@fabric/guest/rdma";
import { readActivity } from "./activity.ts";
import { nativeOptions, nativeAssetBase, nodeBuildDir, version } from "./build-dir.ts";
import { listenControl, listenRetired, requestControl, retiredSocket } from "./control-socket.ts";
import { checkNative, nativeGuest, prepareWasm } from "./local.ts";
import { runMountedGuest } from "./mounted-guest.ts";
import { nativePeer } from "./peer.ts";
import { parseProviderListen, parseProviderOptions } from "./provider-options.ts";
import { readAgent } from "./span-agent.ts";
import { standingGuests } from "./standing-guest.ts";
import { quietState } from "./quiet.ts";
import { rememberedPort } from "./provider-supervisor.ts";
import { providerUpdates } from "./provider-update.ts";
import { defaultRetireMs, supervisedBuild } from "./supervised.ts";
import type { RetiredBuild, Turn } from "./supervised.ts";
import { enrollmentRoutes, isTailAddress, tailscale } from "./fleet-config.ts";
import { discoverMembership, localControl, locateSeed } from "./enrollment.ts";
import { stopWithParent } from "./parent.ts";
import { exportedDirectories, publicationIdHeader, validPublicationId } from "./share.ts";

type Launch = { command: "up" | "join"; args: string[]; home: string };
type OpenJobMount = (mount: NonNullable<GuestExecutionJob["mounts"]>[number], signal: AbortSignal) => ReturnType<typeof openPeerMount>;

async function defaultRouteSource(): Promise<string | undefined> {
  const socket = createSocket("udp4");
  try {
    return await new Promise(resolve => {
      socket.once("error", () => resolve(undefined));
      // UDP connect selects the kernel's source address without sending a packet.
      socket.connect(9, "192.0.2.1", () => resolve(socket.address().address));
    });
  } finally {
    socket.close();
  }
}

export async function listenAddress(
  value: string,
  interfaces?: ReturnType<typeof networkInterfaces>,
  routeSource = defaultRouteSource,
  speed = interfaceSpeedMbps,
): Promise<{ host: string; port: number; advertise: string; links: readonly LinkInterface[] }> {
  const { host, port } = parseProviderListen(value);
  const available = hostLinks(interfaces, speed);
  if (host !== "0.0.0.0") return { host, port, advertise: host, links: available.filter(link => link.address === host) };
  const addresses = Object.entries(interfaces ?? networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).filter(entry => entry.family === "IPv4" && !entry.internal).map(entry => ({ name, address: entry.address })));
  // A VPN tunnel can own the default route while peers sit on the LAN, and
  // container bridges are reachable only from this host. Prefer the rest.
  const physical = addresses.filter(entry => !virtualInterface.test(entry.name));
  const candidates = physical.length ? physical : addresses;
  const source = candidates.length > 1 ? await routeSource() : undefined;
  const primary = candidates.find(entry => entry.address === source)
    ?? candidates.find(entry => privateLan.test(entry.address)) ?? candidates[0];
  const advertise = primary?.address ?? "127.0.0.1";
  const advertised = new Set([advertise, ...physical.map(link => link.address)]);
  // A second interface on the main address's own subnet is the same network, not another link. The kernel routes that
  // subnet through one of them whatever source a socket binds, so a Wi-Fi address beside a wired one declared a path
  // that carried the wired traffic one way and the Wi-Fi traffic the other.
  const main = available.find(link => link.address === advertise);
  const links = available.filter(link => advertised.delete(link.address))
    .filter(link => link.address === advertise || !main || !sharesIpv4Subnet(main, link.address, Math.min(main.prefix, link.prefix)))
    .sort((a, b) => Number(b.address === advertise) - Number(a.address === advertise) || (b.mbps ?? 0) - (a.mbps ?? 0))
    .slice(0, maxProviderLinks);
  return { host, port, advertise, links };
}

const virtualInterface = /^(utun|tun|tap|wg|tailscale|zt|ppp|ipsec|gif|stf|awdl|llw|anpi|docker|br-|veth|virbr|vmnet|vboxnet|bridge|cni|flannel|podman)/;
const privateLan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

type Listener = Awaited<ReturnType<typeof listenAddress>>;

export function providerNetwork(listen: string, interfaces = networkInterfaces, inventory = tailscale) {
  let verified: string | undefined;
  return async (): Promise<Listener> => {
    const available = interfaces();
    const listener = await listenAddress(listen, available);
    const candidates = (listener.host === "0.0.0.0"
      ? Object.values(available).flatMap(entries => entries?.map(entry => entry.address) ?? [])
      : listener.links.map(link => link.address))
      .filter(isTailAddress);
    if (verified && !candidates.includes(verified)) verified = undefined;
    if (!verified && candidates.length) {
      const self = (await inventory())?.self;
      if (self && candidates.includes(self)) verified = self;
    }
    if (!verified) return listener;
    const links = listener.links.filter(link => link.address !== verified).slice(0, maxProviderLinks - 1);
    return { ...listener, links: [...links, { address: verified, prefix: 10, mbps: null }] };
  };
}

export function providerAnnouncements(signal: AbortSignal,
  open: (address: ProviderAddress, ip: string) => Promise<{ multicast: boolean; close(): void }> = announceProvider) {
  let url: string | undefined;
  let socket: Awaited<ReturnType<typeof open>> | undefined;
  const withdraw = () => {
    socket?.close();
    socket = undefined;
  };
  signal.addEventListener("abort", withdraw, { once: true });
  return {
    withdraw,
    get pending() { return !socket?.multicast; },
    async announce(address: ProviderAddress, ip: string) {
      if (signal.aborted) return;
      const changed = url !== address.url;
      if (changed) {
        socket?.close();
        socket = undefined;
        url = address.url;
      }
      if (socket?.multicast) return;
      try {
        const next = await open(address, ip);
        // Retain a working direct socket until multicast recovers.
        if (signal.aborted || (socket && !next.multicast)) { next.close(); return; }
        socket?.close();
        socket = next;
        if (!next.multicast) process.stderr.write(`fabric: Multicast unavailable on ${ip}. Direct discovery still works.\n`);
      } catch {
        if (changed) process.stderr.write("fabric: Discovery unavailable. Clients can still use a reachable enrolled address.\n");
      }
    },
  };
}

export function refreshProviderAddress(current: Listener, read: () => Promise<Listener>,
  publish: (next: Listener) => Promise<void>, signal: AbortSignal, retryAnnouncement?: (ip: string) => Promise<void>) {
  let registered: Listener | undefined = current;
  let refreshing = false;
  return async () => {
    if (refreshing || signal.aborted) return;
    refreshing = true;
    try {
      const next = current.host === "0.0.0.0" ? await read() : current;
      if (signal.aborted) return;
      if (JSON.stringify(registered) === JSON.stringify(next)) {
        await retryAnnouncement?.(next.advertise);
        return;
      }
      registered = undefined;
      await publish(next);
      registered = next;
    } finally {
      refreshing = false;
    }
  };
}

const onLoopback = (url: string) => new URL(url).hostname === "127.0.0.1";
async function storedEnrollment(path: string) {
  try { return membershipWire.enrollment(await privateRead(path)); }
  catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return undefined;
    throw error;
  }
}

const schema = (enrollment: Enrollment) => ({ schema: 1, ...enrollment });

/** What a guest mounts of a directory this provider serves itself. */
const localFilesystem = (execute: (command: unknown) => Promise<unknown>, signal: AbortSignal, payloads?: ReturnType<typeof createFilesystemPayloadAccumulator>) =>
  filesystemFromOperations((op, args, transfer) => execute({
    op, args: transfer instanceof Uint8Array ? [...args, Buffer.from(transfer.buffer, transfer.byteOffset, transfer.byteLength)] : args,
  }), signal, payloads && { payloads });

/** One admitted guest job in this host's native VM. The provider's signal carries its deadline and cancellation. */
async function nativeJob(job: GuestExecutionJob, { id, signal, onEvent, onStdin, span, onResidentMemory }: GuestExecutionContext, maxSeconds: number,
  openMount: OpenJobMount, openStore: () => ReturnType<OpenJobMount>, standing: ReturnType<typeof standingGuests> | undefined): Promise<GuestExecutionResult> {
  const mounts = [];
  const { workDisk } = job;
  try {
    for (const mount of job.mounts ?? []) {
      const { close, transfer, ...fs } = await openMount(mount, signal);
      mounts.push({ fs, close, transfer, guest: mount.at, readOnly: mount.mode === "ro", immutable: mount.snapshot !== undefined });
    }
    if (job.standing) {
      if (!standing) throw new Error("This provider keeps no standing guests");
      const result = await standing.run(job, { id, signal, onEvent, ...(onStdin && { onStdin }) },
        mounts.map(({ fs, guest }) => ({ fs, at: guest, readOnly: true })));
      return { ...result, transfers: mounts.flatMap(({ guest, transfer }) => transfer(guest) ?? []) };
    }
    if (job.machineStore) {
      const { close, transfer, ...fs } = await openStore();
      mounts.push({ fs, close, transfer, guest: machineStoreAt, readOnly: false, immutable: false });
    }
    if (!workDisk) throw new Error("A native guest job needs the work disk its provider allocated");
    const env = job.env;
    const result = await nativeGuest([job.command, ...job.args, ...(span ? ["--work-disk"] : [])], {
      ...(onResidentMemory && { onResidentMemory }),
      cpus: job.cpus, memoryMiB: job.memoryMiB, signal, timeoutMs: maxSeconds * 1000, workDisk,
      ...(job.network !== undefined && { network: job.network }),
      exportMounts: mounts.map(({ fs, guest, readOnly, immutable }) => ({ fs, guest, readOnly, immutable })),
      onEvent: event => { void onEvent(event.type === "booted" ? { ...event, backend: "native-vm" } : event); },
      // The outcome carries a capped copy of the output. These events carry all of it while the guest runs.
      onStdout: data => onEvent({ type: "output", stream: "stdout", data }),
      onStderr: data => onEvent({ type: "output", stream: "stderr", data }),
      ...(onStdin && { onStdin }),
      ...(job.input !== undefined && { input: typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input }),
      ...(job.workspaceEdits && { workspaceEdits: job.workspaceEdits }), ...(job.workspaceChanges && { workspaceChanges: job.workspaceChanges }),
      ...(job.workspaceOverlay && { workspaceOverlay: job.workspaceOverlay }), ...(job.root && { root: job.root }),
      ...(env !== undefined && { env }), ...(job.cwd !== undefined && { cwd: job.cwd }), ...(job.user !== undefined && { user: job.user }),
    });
    const image = parseSha256(result.backend.nativeLinuxImage);
    if (!image.ok) throw new Error(`Invalid native image digest. ${image.error.message}`);
    const { observed, timings: { bootMs, execMs, stopMs } } = result;
    return {
      transfers: mounts.flatMap(({ guest, transfer }) => transfer(guest) ?? []),
      exitCode: result.exitCode, signal: result.signal, stdout: result.stdout.toString(), stderr: result.stderr.toString(),
      truncated: result.truncated,
      backend: { ...result.backend, nativeLinuxImage: image.value },
      placement: { mode: "local", guest: { onlineCpus: observed.onlineCpus, online: observed.online,
        ...(observed.linuxMemTotalMiB !== undefined && { linuxMemTotalMiB: observed.linuxMemTotalMiB }) } },
      timing: { bootMs, execMs, stopMs },
    };
  } finally {
    const cleanup = await Promise.allSettled(mounts.map(({ close }) => close()));
    const failed = cleanup.find(item => item.status === "rejected");
    if (failed && !signal.aborted) throw failed.reason;
  }
}

/** Where all of this user's providers on this machine share the images they fetch. */
function machineImages() {
  if (process.env.FABRIC_MACHINE_IMAGES) return resolve(process.env.FABRIC_MACHINE_IMAGES);
  const cache = process.env.XDG_CACHE_HOME || (process.platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache"));
  return join(cache, "fabric", "images");
}

type FileExports = Awaited<ReturnType<typeof createFileExports>>;

/** Withdraws an export that a replaced build of this provider published and still serves. */
async function withdrawFromRetired(home: string, builds: readonly RetiredBuild[], path: string, publicationId: string | undefined) {
  for (const { pid } of builds) {
    const reply = await requestControl(home, { method: "DELETE", path, ...(publicationId && { headers: { [publicationIdHeader]: publicationId } }) },
      retiredSocket(pid)).catch(() => undefined);
    reply?.resume();
    if (reply?.statusCode === 200) return true;
    if (reply && reply.statusCode !== 404) throw new MembershipError(reply.statusCode ?? 500, "The build that serves this export could not withdraw it");
  }
  return false;
}

/** The directories that replaced builds still export. Fails when one cannot say. */
async function retiredDirectories(home: string, builds: readonly RetiredBuild[]) {
  return (await Promise.all(builds.map(({ pid }) => exportedDirectories(home, retiredSocket(pid))))).flat();
}

export async function localExportControl(request: IncomingMessage, response: ServerResponse, files: FileExports | undefined,
  elsewhere: (path: string, publicationId: string | undefined) => Promise<boolean> = async () => false,
  directoriesElsewhere: () => Promise<string[]> = async () => []) {
  const path = request.url ?? "";
  const list = request.method === "GET" && path === "/exports";
  const publish = request.method === "POST" && path === "/exports";
  const withdraw = request.method === "DELETE" && path.startsWith("/exports/");
  if (!list && !publish && !withdraw) return false;
  try {
    if (!files) throw new MembershipError(503, "The provider is not serving exports yet");
    if (list) {
      membershipResponse(response, 200, { directories: [...files.directories(), ...await directoriesElsewhere()] });
      return true;
    }
    const publicationId = request.headers[publicationIdHeader];
    if (publicationId !== undefined && !validPublicationId(publicationId)) {
      throw new MembershipError(400, "Invalid export publication ID");
    }
    if (publish) {
      const document = membershipWire.document(await readMembershipBody(request, membershipBodyLimit));
      const published = await files.publish(document, response, publicationId);
      response.on("close", () => { files.unpublish(published.name, response); });
      if (response.destroyed) files.unpublish(published.name, response);
      else {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.write(`${JSON.stringify(published)}\n`);
      }
    } else {
      const name = decodeURIComponent(path.slice("/exports/".length));
      const removed = await files.withdraw(name, publicationId) || await elsewhere(path, publicationId);
      if (!response.destroyed) membershipResponse(response, removed ? 200 : 404, { removed });
    }
  } catch (error) {
    if (!response.headersSent && !response.destroyed) {
      const status = error instanceof MembershipError ? error.status : 400;
      membershipResponse(response, status, { error: error instanceof Error ? error.message : "Invalid export" });
    }
  }
  return true;
}

/** A build that handed its sockets over has nothing left to close. */
async function closeListening(server: Server) {
  if (server.listening) await server[Symbol.asyncDispose]();
}

/** How long a handover's old build may finish its jobs, from the request's `retireMs`. */
function retireTime(document: unknown) {
  const value = document === null || typeof document !== "object" ? undefined : field(document, "retireMs");
  if (value === undefined) return defaultRetireMs;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maxUpdateDrainMs) {
    throw new MembershipError(400, "retireMs must be a whole number of milliseconds up to a week");
  }
  return value;
}

async function launch({ command, args, home }: Launch) {
  using service = supervisedBuild();
  const { values, maxSeconds, maxJobs, memoryBudgetMiB, memoryFloorMiB, workDiskMiB, connectionRate, name, workspaces, activityViewers } = parseProviderOptions(command, args);
  if (!service && !values["keep-running"]) stopWithParent();
  limitGuestConnections(connectionRate);
  const allowGuestNetwork = values["allow-guest-network"] === true;
  const cpus = availableParallelism();
  const concurrency = Math.min(cpus, maxJobs ?? cpus);
  const readNetwork = providerNetwork(values.listen ?? "0.0.0.0:0");
  const listener = await readNetwork();
  const { host, port, advertise, links } = listener;
  const identity = await providerIdentity(home);
  const { id } = identity;
  const statePath = join(home, savedState.enrollment.file);
  const saved = await storedEnrollment(statePath);
  const authorityPath = join(home, savedState.authority.file);
  if (command === "up" && saved) throw new Error("This identity already joined a fabric. Use fabric join to restart it.");
  if (command === "join" && await access(authorityPath).then(() => true, () => false)) throw new Error("This identity already owns a fabric. Use fabric up.");
  const invite = values["invite-file"] ? membershipWire.invite(await privateRead(values["invite-file"])) : undefined;
  if (command === "join" && !invite && !saved) throw new Error("A first join requires --invite-file");
  if (invite && saved && (invite.seed.id !== saved.seed.id || invite.fabricName !== saved.fabricName)) {
    throw new Error("This identity already joined a different fabric");
  }
  const stop = new AbortController();
  let enrollment: Enrollment | undefined;
  let address: ProviderAddress;
  let authority: MemberStore | undefined;
  let localScopes: LocalMemberScopes | undefined;
  let client: ReturnType<typeof membershipClient> | undefined;
  let rdma: { helper: RdmaHelper; floorMiB: number } | undefined;
  let localLinks: readonly LinkInterface[] = links;
  let probes: ReadonlyMap<string, RoceProbe> | undefined;
  async function providers(signal?: AbortSignal): Promise<readonly ProviderAddress[]> {
    if (authority) {
      // The build that replaced this one owns the file, and a removal there ends mounts here too.
      if (authority.frozen) await authority.refresh();
      return [...(address === undefined ? [] : [address]), ...authority.providers()];
    }
    if (!client) throw new MembershipError(503, "The provider is joining");
    return client.providers(signal);
  }
  async function liveMembers(signal?: AbortSignal): Promise<ReadonlySet<ProviderId>> {
    return new Set((await providers(signal)).map(provider => provider.id));
  }
  /** The providers on this one's network, asked with the guest-jobs grant a job for them would need. */
  async function neighbours(signal: AbortSignal) {
    const grants = new Map<ProviderId, string>();
    return imagePeers({ id, links: localLinks }, await providers(signal), async (target, path, signal) => {
      let grant = grants.get(target.id);
      if (grant === undefined) {
        if (authority) grant = authority.issue(authority.self.credential, target.id, "guest-jobs");
        else if (client) grant = await client.grant(target.id, "guest-jobs", signal);
        else throw new MembershipError(503, "The provider is joining");
        grants.set(target.id, grant);
      }
      return pinnedRequest(target, path, { signal, localLinks, headers: { authorization: `Bearer ${grant}` } }, identity);
    });
  }
  let fileOwner: FileExports | undefined;
  let artifacts: Awaited<ReturnType<typeof publishPeerReleases>> | undefined;
  let peers: PeerSessions | undefined;
  let applicationHost: ApplicationHost | undefined;
  let application: PeerHandler | undefined;
  /** Set once a newer build takes this provider's new work. */
  let replaced = false;
  const control = createServer(async (request, response) => {
    try {
      if (stop.signal.aborted || !enrollment) throw new MembershipError(503, "The provider is unavailable");
      if (request.method === "GET" && request.url === "/") {
        const seed = client?.seedAddress() ?? address;
        membershipResponse(response, 200, { self: address, enrollment: schema({ ...enrollment, seed }) });
      } else if (request.method === "GET" && request.url === "/version") {
        membershipResponse(response, 200, { version, pid: process.pid });
      } else if (request.method === "GET" && request.url === "/peer-sessions") {
        membershipResponse(response, 200, { sessions: peers?.stats() ?? [] });
      } else if (authority && request.method === "POST" && request.url === "/invite") {
        const scopes = await requestDocument(request, membershipWire.inviteRequest);
        membershipResponse(response, 200, { schema: 1, fabricName: authority.fabricName, seed: address, code: await authority.invite(scopes) });
      } else if (request.url?.startsWith("/workspace-access/") && (request.method === "PUT" || request.method === "DELETE")) {
        const member = membershipProviderId(request.url.slice("/workspace-access/".length));
        const allowed = request.method === "PUT";
        const changed = await (authority ?? localScopes)?.setWorkspaceAccess(member, allowed);
        membershipResponse(response, 200, { changed: changed ?? false });
      } else if (authority && request.method === "DELETE" && request.url?.startsWith("/members/")) {
        const revoked = await authority.revoke(membershipProviderId(request.url.slice("/members/".length)));
        membershipResponse(response, 200, { revoked });
      } else if (request.method === "DELETE" && request.url?.startsWith("/roots/")) {
        const [, , digest, jobText, owner] = request.url.split("/");
        const sha256 = parseSha256(digest);
        const job = parseJobId(jobText);
        if (!sha256.ok || !job.ok) throw new MembershipError(400, "Invalid root cleanup identity");
        const removed = await roots?.discard(sha256.value, job.value, membershipProviderId(owner));
        membershipResponse(response, 200, { removed: removed ?? false });
      } else if (service && request.method === "POST" && request.url === "/handover") {
        const retireMs = retireTime(await requestDocument(request, membershipWire.document));
        try { membershipResponse(response, 200, await service.handover(retireMs)); }
        catch (error) { membershipResponse(response, 409, { error: error instanceof Error ? error.message : String(error) }); }
      } else if (!await localExportControl(request, response, fileOwner,
        (path, publicationId) => withdrawFromRetired(home, service?.retired() ?? [], path, publicationId),
        () => retiredDirectories(home, service?.retired() ?? []))) {
        membershipResponse(response, 404, {});
      }
    } catch (error) {
      if (!response.destroyed) membershipResponse(response, error instanceof MembershipError ? error.status : 500, {});
    }
  });
  /** After a handover the replacement answers the control socket and passes on withdrawals of exports published here. */
  const retiredExports = createServer(async (request, response) => {
    if (request.method === "POST" || !await localExportControl(request, response, fileOwner)) membershipResponse(response, 404, {});
  });
  await using _retiredExports = { [Symbol.asyncDispose]: () => closeListening(retiredExports) };
  await using _control = service ? { [Symbol.asyncDispose]: () => closeListening(control) } : await listenControl(control, home);

  let server: Awaited<ReturnType<typeof createWorkspaceServer>> | undefined;
  let roots: Awaited<ReturnType<typeof openGuestRoots>> | undefined;
  let standing: ReturnType<typeof standingGuests> | undefined;
  const store = machineStore();
  const close = async () => {
    server?.cancelJobs();
    application = undefined;
    try { await applicationHost?.dispose(); }
    finally {
      artifacts?.close();
      peers?.close();
      try {
        if (server?.listening) await server[Symbol.asyncDispose]();
        else server?.closeAllConnections();
        await standing?.close();
        await fileOwner?.close();
        await store.close();
        roots?.close();
        await roots?.settled();
        await (authority ?? localScopes)?.settled();
      } finally {
        control.closeAllConnections();
      }
    }
  };
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    if (command === "up") authority = await MemberStore.open(authorityPath, id, name, values["fabric-name"] === undefined ? undefined : membershipName(values["fabric-name"]));
    else localScopes = await LocalMemberScopes.open(join(home, savedState.localScopes.file));
    const [{ machine, kernel, cpus: maxJobCpus, wasmKernel }, manifest, native, { helper }, engine] = await Promise.all([
      prepareWasm(),
      readFile(join(nodeBuildDir, "mf-manifest.json")),
      checkNative(),
      detectRdma(nativeAssetBase, stop.signal),
      nativePeer(stop.signal),
    ]);
    const workDisks = !native.available ? undefined : await openWorkDisks(join(home, "work-disks"), {
      pendingBytes: filesystem => roots?.pendingBytes(filesystem) ?? 0,
      reclaimableBytes: filesystem => roots?.reclaimableBytes(filesystem) ?? 0,
      reclaim: async (bytes, signal, filesystem) => { await roots?.reclaimDisk(bytes, signal, filesystem); },
    }).then(disks => ({ supported: true as const, disks }), error => {
      if (!(error instanceof WorkDiskUnsupported)) throw error;
      return { supported: false as const, refusal: error };
    });
    if (workDisks && !workDisks.supported) process.stderr.write(`fabric: This provider refuses native guest jobs. ${workDisks.refusal.message}\n`);
    const files = fileOwner = await createFileExports({
      exporter: id,
      home,
      nativeLocks: engine,
      origin() {
        if (address === undefined) throw new MembershipError(503, "The provider is not listening");
        return address.url;
      },
      liveMembers,
      signal: stop.signal,
    });
    const active = new Map(helper?.interfaces.map(link => [link.address, link.roce]));
    const withRdma = (links: Listener["links"]) => links.map(link => {
      const roce = active.get(link.address);
      return roce ? { ...link, roce } : link;
    });
    localLinks = withRdma(links);
    const interfaces = helper?.interfaces.filter(link => localLinks.some(local => local.address === link.address));
    if (helper && interfaces?.length) {
      rdma = { helper: { ...helper, interfaces }, floorMiB: memoryFloorMiB ?? defaultMemoryFloorMiB() };
      probes = await listenRdmaProbes(rdma.helper, rdma.floorMiB, stop.signal);
    }
    const releases = [...values["publish-release"] ?? []];
    if (values["publish-task"]?.length) {
      const { buildTaskRelease } = await import("./task-build.ts");
      const built = await buildTaskRelease(values["publish-task"], home, false, stop.signal);
      releases.push(built.directory);
      console.error(`Built ${built.tasks.join(", ")}. Consumer pin: export FABRIC_PIN=${built.pin}`);
    }
    if (releases.length) artifacts = await publishPeerReleases(releases, liveMembers);
    const startUpdates = () => providerUpdates({ home, self: id, signal: stop.signal,
      seed: () => authority ? id : (client?.seedAddress() ?? enrollment?.seed)?.id });
    let updates: Awaited<ReturnType<typeof startUpdates>> | undefined;
    const sessions = new PeerSessions({ key: identity, localLinks, provider: id,
      async handle(session, frame, body, signal) {
        if (frame.operation === peerOperation.application) {
          return application ? application(session, frame, body, signal) : { error: 1 };
        }
        if (frame.operation === peerOperation.update) return updates ? updates.reply(session.peer, body) : { error: 1 };
        if (frame.operation === peerOperation.job || frame.operation === peerOperation.spanLink) {
          if (!server) throw new Error("The provider is not serving jobs yet");
          return server.handlePeer(session, frame, body, signal);
        }
        if (frame.operation === peerOperation.artifactOpen || frame.operation === peerOperation.artifactClose ||
            artifacts?.owns(session, frame.stream)) {
          return artifacts ? artifacts.handle(session, frame, body, signal) : { error: 1 };
        }
        return files.handlePeer(session, frame, body, signal);
      },
      admit: async (peer, signal) => (await liveMembers(signal)).has(peer),
      // Lanes are admitted against the floor and effective host or cgroup memory that guest admission uses.
      ...(rdma && engine && { native: { engine, memory: { floorMiB: rdma.floorMiB, sample: hostMemorySampler() } },
        probe: probeTransports(rdma.helper, rdma.floorMiB) }) });
    peers = sessions;
    const artifactManifest = createHash("sha256").update(manifest).digest("hex");
    // A native VM guest may take the whole guest-RAM budget. Without one, every guest is a Wasm guest.
    const maxMemoryMiB = native.available ? memoryBudgetMiB : Math.min(memoryBudgetMiB, wasmGuestMaximumMiB);
    if (native.available && workDisks?.supported && Math.min(maxJobCpus, cpus) >= guestRootBuilder.cpus && maxMemoryMiB >= guestRootBuilder.memoryMiB) {
      roots = await openGuestRoots(join(home, "fleet-roots"), nativeOptions, { shared: machineImages(), imagePeers: neighbours, log: message => process.stderr.write(`${message}\n`), workDisks: workDisks.disks,
        inUseElsewhere: digest => service?.retired().some(build => build.roots.includes(digest)) ?? false,
        ...(rdma && { rdma: { helper: rdma.helper, nativeDigest: native.imageDigest } }) }).catch(error => {
        if (!(error instanceof DiskBackingError)) throw error;
        process.stderr.write(`fabric: This provider keeps no root images. ${error.message}\n`);
        return undefined;
      });
    }
    const capabilities = parseProviderCapabilities({
      schema: 1, id, name, host: await hostIdentity(id), platform: process.platform, architecture: guestArchitecture(process.arch),
      release: { name: `fabric_${artifactManifest}`, publisher: id, version, artifactManifest },
      ...(artifacts?.publishedReleases && { publishedReleases: artifacts.publishedReleases }),
      backends: [{ kind: "wasm", cost: "emulated", wasmKernel, jit: false },
        ...(native.available ? [{ kind: "native-vm", cost: "native", hypervisor: native.hypervisor, nativeLinuxImage: native.imageDigest }] : []),
        ...(Object.keys(workspaces).length ? [{ kind: "process", cost: "host-user", user: userInfo().username }] : [])],
      unavailable: native.available ? [] : [{ kind: "native-vm", why: native.reason }],
      ...(allowGuestNetwork && { directNetworking: true }),
      ...(allowGuestNetwork && native.available && !native.directNetwork && {
        nativeNetworkRefusal: native.directNetworkReason ?? "The native launcher does not support direct networking" }),
      ...(workDisks && !workDisks.supported && { nativeAdmissionRefusal: workDisks.refusal.message }),
      limits: { cores: maxJobCpus, capacitySlots: concurrency, maxGuestMemoryMiB: maxMemoryMiB, maxSeconds },
      workspaces: Object.keys(workspaces),
    });
    if (!capabilities.ok) throw new Error(capabilities.error.message);
    const verifiedCapabilities = capabilities.value;
    const nativeDirectNetwork = native.available ? native.directNetwork : undefined;
    const nativeDirectNetworkReason = native.available ? native.directNetworkReason : undefined;
    const guestBackends = verifiedCapabilities.backends.flatMap(backend => backend.kind === "process" ? [] : [backend]);
    const wasmBackend = guestBackends.find(backend => backend.kind === "wasm");
    if (!wasmBackend) throw new Error("The enrolled provider needs its Wasm backend");
    const nativeBackend = guestBackends.find(backend => backend.kind === "native-vm");
    standing = nativeBackend && workDisks?.supported && roots ? standingGuests({
      provider: { id, name }, agent: () => readAgent(guestArchitecture(process.arch)), cpus: maxJobCpus, memoryMiB: maxMemoryMiB,
      root: (sha256, job) => roots?.acquire(sha256, job, id), workDisk: signal => workDisks.disks.allocate(workDiskMiB, signal),
      backend: nativeBackend, memoryBudgetMiB, log: message => process.stderr.write(`fabric: ${message}\n`),
    }) : undefined;
    const startGuest = async (job: GuestExecutionJob, context: GuestExecutionContext): Promise<GuestExecutionResult> => {
      const payloads = job.mounts?.length ? createFilesystemPayloadAccumulator() : undefined;
      const openMount: OpenJobMount = async (mount, signal) => {
        const grant = parseMountGrant(mount.grant);
        if (!grant.ok) throw new Error(grant.error.message);
        if (grant.value.exporter === id) {
          const local = await files.openLocal(grant.value, signal);
          return { ...localFilesystem(local.execute, signal, payloads), close: local.close, transfer: () => undefined };
        }
        const current = await providers(signal).catch(() => []);
        const url = new URL(grant.value.url).origin;
        const target = current.find(provider => provider.id === grant.value.exporter && provider.url === url) ?? { id: grant.value.exporter, url };
        return openPeerMount(sessions, target, grant.value, { export: grant.value.export, mode: mount.mode, job: context.id, ...(mount.snapshot && { snapshot: mount.snapshot }) }, signal, payloads);
      };
      let why = nativeVmUnsupported(job) ?? (native.available
        ? job.network === "direct" && !native.directNetwork
          ? native.directNetworkReason ?? "The native launcher does not support direct networking"
          : undefined
        : native.reason);
      if (job.backend !== "wasm" && why === undefined) {
        try {
          const result = await nativeJob(job, context, maxSeconds, openMount, async () => {
            const mounted = await store.mount();
            return { ...localFilesystem(mounted.execute, context.signal), close: mounted.close, transfer: () => undefined };
          }, standing);
          const filesystem = payloads?.snapshot();
          return { ...result, ...(filesystem && { filesystem }) };
        }
        catch (error) {
          if (!(error instanceof FabricUnavailableError) || error.capability !== "native-vm" || job.backend === "native-vm" || wasmUnsupported(job)) throw error;
          why = error.reason;
        }
      }
      const result = job.mounts?.length
        ? await runMountedGuest(machine, kernel, openMount, job, context)
        : await machine.run(job.command, job.args, {
          kernel, cpus: job.cpus, memoryMiB: job.memoryMiB, signal: context.signal, onEvent: context.onEvent,
          ...(job.network !== undefined && { network: job.network }),
          input: typeof job.input === "object" ? Buffer.from(job.input.base64, "base64") : job.input,
          ...(context.onStdin && { onStdin: context.onStdin }),
          env: job.env, cwd: job.cwd, user: job.user,
        });
      const filesystem = payloads?.snapshot();
      return { ...result, backend: wasmBackend,
        ...(filesystem && { filesystem }),
        ...(job.backend === undefined && why !== undefined && { fallback: { from: "native-vm", why } }) };
    };
    function verify(token: string, scope: GrantScope) {
      if (!token) throw new MembershipError(401, "A grant is required");
      if (authority) return authority.verify(token, id, scope);
      if (!client) throw new MembershipError(503, "The provider is joining");
      return client.check(token, scope).catch(error => {
        if (error instanceof MembershipHttpError && error.status < 500) {
          throw new MembershipError(error.status, "The authority refused the grant");
        }
        throw new MembershipError(503, "The authority could not verify the grant");
      });
    }
    const sampleCpu = hostCpuSampler();
    const idle = idleCores(cpus);
    const gpu = process.platform === "linux" && process.arch === "arm64" && hasGb10() ? gpuReservation(home) : undefined;
    const pressure = hostPressure(memoryFloorMiB);
    let pressureReason: string | undefined;
    let sampling = false;
    async function sampleLoad() {
      if (sampling) return;
      sampling = true;
      try {
        const cpu = sampleCpu();
        idle.record(cpu);
        const { peak, current } = gpu?.reservation() ?? { peak: 0, current: 0 };
        const next = pressure(cpu, await readPressure(), Math.max(0, peak - current));
        if (next !== pressureReason) process.stderr.write(`Fabric admission: ${next ?? "host pressure cleared"}\n`);
        pressureReason = next;
      } finally {
        sampling = false;
      }
    }
    await Promise.all([gpu?.refresh(), sampleLoad()]);
    using gpuInterval = gpu && setInterval(() => void gpu.refresh(), 5000).unref();
    using cpuInterval = setInterval(() => void sampleLoad(), 1000).unref();
    const membership = computeMembership({
      id, authority, ...(localScopes && { localScopes }), verify, address: () => address,
      capabilities() {
        const refusal = workDisks?.supported && workDisks.disks.admissionRefusal(workDiskMiB);
        return refusal ? { ...verifiedCapabilities, nativeAdmissionRefusal: refusal } : verifiedCapabilities;
      },
      admissionRefusal: () => replaced ? "A newer build of this provider takes new work" : quietState(home)?.reason ?? pressureReason ?? gpu?.refusal(),
      ...(activityViewers.size && { activity: { viewers: activityViewers, read: () => readActivity(home) } }),
      hostSample: async () => (await import(/* webpackIgnore: true */ "@fabric/bench/fleet")).sampleFleetHost(),
      offer: () => {
        const hostCpuPercent = sampleCpu();
        return { provider: id, ...(roots && { roots: roots.offer() }), ...(hostCpuPercent !== undefined && { hostCpuPercent }),
          freeCores: server?.freeCores() ?? 0, freeSlots: server?.freeSlots() ?? 0,
          ...(server?.memoryOffer() ?? { freeMemoryMiB: 0, freeGuestBudgetMiB: 0 }), at: Date.now() };
      },
    });
    server = await createWorkspaceServer({
      membership, providerId: id, name, cpus, idleCores: idle.idle,
      ...(service && { heldElsewhere: () => service.retired().reduce(addHeld, nothingHeld) }),
      maxJobCpus, concurrency, workspaces, memoryBudgetMiB, maxMemoryMiB, maxSeconds, guestBackends, files, startGuest, ...(roots && { roots }),
      allowGuestNetwork,
      ...(nativeDirectNetwork !== undefined && { nativeDirectNetwork }),
      ...(nativeDirectNetworkReason !== undefined && { nativeDirectNetworkReason }),
      ...(workDisks && { workDisks: { allocate: async signal => {
        if (!workDisks.supported) throw workDisks.refusal;
        return workDisks.disks.allocate(workDiskMiB, signal);
      } } }),
      ...(memoryFloorMiB !== undefined && { memoryFloorMiB }),
      ...(gpu && { protectedMemoryMiB: gpu.reservation,
        admissionLog: (message: string) => process.stderr.write(message + "\n") }),
      async connectSpanPeer(peer, signal) {
        const target = (await providers(signal)).find(provider => provider.id === peer);
        if (!target) throw new Error("The Span origin is missing from enrolled membership: " + peer);
        return sessions.connect(target, signal);
      },
      tls: { key: identity.key, cert: identity.cert, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: false },
    });
    // A guest can take gigabytes in a second, so this runs more often than the load samples.
    using _memoryInterval = setInterval(() => server?.watchMemory(), 250).unref();
    server.on("upgrade", (request, socket, head) => { void sessions.accept(request, socket, head); });
    const serving = server;
    // A replaced build answers what it already accepted and keeps no connection for more.
    serving.prependListener("request", (_request, response) => { if (replaced) response.shouldKeepAlive = false; });
    if (stop.signal.aborted) return 0;
    let bound: number;
    let turn: Turn | undefined;
    if (service) {
      try { turn = await service.turn(stop.signal); }
      catch (error) {
        if (stop.signal.aborted) return 0;
        throw error;
      }
      bound = turn.port;
      // The previous build could write these until now.
      await Promise.all([authority?.refresh(), localScopes?.thaw(), roots?.refresh()]);
    } else {
      const portPath = join(home, "port");
      const remembered = port === 0 ? await rememberedPort(portPath) : undefined;
      await listenTcp(serving, host, remembered ?? port, remembered !== undefined);
      const listening = serving.address();
      if (!listening || typeof listening === "string") throw new Error("The provider needs a TCP address");
      bound = listening.port;
      if (port === 0 && bound !== remembered) await privateWrite(portPath, `${bound}\n`);
    }
    updates = await startUpdates();
    const origin = (ip: string) => membershipOrigin(new URL(`https://${ip}:${bound}`).origin);
    const location = (ip: string): ProviderAddress => ({ id, url: origin(ip),
      ...(localLinks.length && { links: localLinks.map(({ address, ...link }) => {
        const roceProbe = probes?.get(address);
        return { ...link, url: origin(address), ...(roceProbe && { roceProbe }) };
      }) }),
    });
    const announcements = values["no-announce"] ? undefined : providerAnnouncements(stop.signal);
    const announce = async (ip: string) => announcements?.announce(address, ip);
    const listenShared = async ({ control: controlHandle, tcp }: Turn) => {
      serving.listen(tcp);
      control.listen(controlHandle);
      await Promise.all([serving, control].map(server => server.listening || once(server, "listening")));
    };
    async function openClient(joined: Enrollment) {
      if (joined.access.id !== id) throw new Error("Enrollment does not belong to this provider identity");
      const routes = await enrollmentRoutes(home, localLinks);
      client = membershipClient(joined, seed => locateSeed(seed, new URL(address.url).hostname), identity, routes.links, routes.route);
      enrollment = joined;
      return client;
    }
    address = location(advertise);
    if (authority) enrollment = { fabricName: authority.fabricName, seed: address, access: authority.self };
    else if (saved && !invite) await openClient(saved);
    // Connections have waited in the socket since the previous build stopped listening. The first one finds everything it needs.
    if (turn) await listenShared(turn);
    await announce(advertise);
    if (!authority) {
      let joined = saved;
      if (invite) {
        try { joined = await redeemInvite(invite, invite.seed, address, name, identity); }
        catch (error) {
          if (error instanceof MembershipHttpError || error instanceof PinnedRequestDispatched) throw error;
          const found = await locateSeed(invite.seed, onLoopback(invite.seed.url) ? "127.0.0.1" : advertise);
          if (found.url === invite.seed.url) throw error;
          joined = await redeemInvite(invite, found, address, name, identity);
        }
        await privateWrite(statePath, JSON.stringify(schema(joined)));
      }
      if (!joined) throw new Error("Enrollment does not belong to this provider identity");
      const members = client ?? await openClient(joined);
      if (!invite) await members.register(address.url, address.links);
      await members.providers().catch(() => {});
    }
    const refreshAddress = refreshProviderAddress(listener, readNetwork, async next => {
      localLinks = withRdma(next.links);
      sessions.updateLocalLinks(localLinks);
      address = location(next.advertise);
      await announce(next.advertise);
      if (client && !stop.signal.aborted) {
        client.updateRoutes(await enrollmentRoutes(home, localLinks));
        await client.register(address.url, address.links, stop.signal);
      }
    }, stop.signal, announce);
    using networkInterval = host === "0.0.0.0" || announcements?.pending ? setInterval(() => {
      if (replaced) return;
      void refreshAddress().then(() => {
        if (host !== "0.0.0.0" && !announcements?.pending) clearInterval(networkInterval);
      }).catch(error => {
        if (!stop.signal.aborted) console.error("fabric: Cannot refresh provider address. Will retry.", error.message);
      });
    }, 15_000).unref() : undefined;
    const applicationModule = values["application-host"];
    if (applicationModule && !stop.signal.aborted) {
      const module: unknown = await import(/* webpackIgnore: true */ pathToFileURL(resolve(applicationModule)).href);
      const bootstrap = field(module, "startPeerApplication");
      if (typeof bootstrap !== "function") throw new TypeError("--application-host must export startPeerApplication");
      // This is trusted operator code, with the same privileges as the CLI.
      const start: StartPeerApplication = bootstrap as StartPeerApplication;
      const { host, allow } = await start({ self: address, sessions, providers, signal: stop.signal });
      applicationHost = host;
      application = servePeerApplicationHost({ host, allow, liveMembers });
    }
    if (!stop.signal.aborted) {
      if (!enrollment) throw new Error("The provider has no enrollment");
      process.stdout.write(`Fabric ${enrollment.fabricName} provider ${name} ${id} at ${address.url}\n`);
      let retiredControl: AsyncDisposable | undefined;
      service?.serving(version, {
        async retire() {
          replaced = true;
          serving.close();
          control.close();
          announcements?.withdraw();
          await Promise.all([authority?.freeze(), localScopes?.freeze()]);
          sessions.retire();
          serving.replaced();
          retiredControl = await listenRetired(retiredExports, home).catch(error => {
            process.stderr.write(`fabric: ${error.message}\n`);
            return undefined;
          });
        },
        async resume(turn) {
          await Promise.all([authority?.thaw(), localScopes?.thaw()]);
          replaced = false;
          sessions.resume();
          await listenShared(turn);
          await closeListening(retiredExports);
          await retiredControl?.[Symbol.asyncDispose]();
          await announce(advertise);
          // The failed build registered its own probes.
          await client?.register(address.url, address.links).catch(() => {});
        },
        remaining() {
          const busy = files.busy() || serving.active.size > 0 ||
            sessions.stats().some(session => !session.idle || session.native?.descriptors || session.native?.busySlots);
          return busy ? { pid: process.pid, at: Date.now(), ...serving.held(), roots: roots?.inUse() ?? [] } : undefined;
        },
        exit: shutdown,
      });
      await once(stop.signal, "abort");
    }
    return 0;
  } finally {
    stop.abort();
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    await close();
  }
}

function providerRow(view: ProviderView) {
  const backends = view.state === "ready" ? view.capabilities.backends.map(backend => backend.kind) : [];
  return { ...providerNameAndId(view), state: view.state, backends };
}

export function describeTransportLink(address: string, { mbps, roce }: Pick<LinkInterface, "mbps" | "roce">) {
  return `${address} TCP${roce ? ` and RoCEv2 on ${roce}` : ""}${mbps === null ? "" : ` at ${mbps} Mb/s`}`;
}

/** Why a route has no round trip: the selector times a route only when it has another of its kind to compare. */
function unmeasured(route: MeasuredTransport, routes: readonly MeasuredTransport[]) {
  if (route.kind === "tcp" && route.main && routes.filter(other => other.kind === "tcp").length === 1) {
    return "RTT not measured because it is the only TCP route";
  }
  if (route.kind === "rocev2") return `RTT not measured because no RoCEv2 probe answered within ${transportProbeBudgetMs} ms`;
  if (!isIPv4(route.remote)) return "RTT not measured because the probe times IPv4 handshakes only";
  return `RTT not measured because no handshake answered within ${transportProbeBudgetMs} ms`;
}

export function describeRoute(route: MeasuredTransport, routes: readonly MeasuredTransport[] = [route]) {
  const choice = route.kind === "rocev2" ? `RoCEv2 ${route.local} to ${route.remote} on ${route.device}` : `TCP ${route.url}`;
  const where = route.kind === "rocev2" ? "shared RoCEv2 link" : route.main ? "main address" : "shared subnet";
  const reason = route.rttMs !== undefined && route.frameMs !== undefined
    ? `${route.rttMs.toFixed(3)} ms ${route.kind === "rocev2" ? "RTT" : "handshake"} and ${route.frameMs.toFixed(3)} ms a frame${route.mbps === null ? "" : ` at ${route.mbps} Mb/s`}`
    : `${where}, ${unmeasured(route, routes)}`;
  return `${choice} with ${reason}`;
}

/**
 * Every provider fabric ls lists with the membership that reaches it. Several configured homes list the providers
 * fabric status lists, each once.
 */
export async function providerListing(home: string, discover: (home: string) => Promise<Membership>) {
  const { configuredFleet } = await import("./fleet-selection.ts");
  const fleet = await configuredFleet(home, discover);
  if (!fleet) {
    const membership = await discover(home);
    return { warnings: [], entries: membership.registry.list().map(view => ({ view, membership, fabric: undefined })) };
  }
  return { warnings: fleet.warnings, entries: fleet.providers.map(member => ({
    view: member.view, membership: fleet.memberships.get(member.home)!, fabric: member.fabric,
  })) };
}

export async function membershipCommand(command: string, args: string[]) {
  const home = fabricHome();
  if (command === "up" || command === "join") return launch({ command, args, home });
  function local<T>(method: string, path: string, decode: (bytes: Uint8Array) => T, body?: unknown) {
    return localControl(home, method, path, decode, body);
  }

  if (command === "invite") {
    const { values } = parseArgs({ args, options: { out: { type: "string" }, "workspace-commands": { type: "boolean" } } });
    if (!values.out) throw new Error("fabric invite requires --out FILE");
    const scopes = values["workspace-commands"] ? ["guest-jobs", "workspace-commands"] : ["guest-jobs"];
    const invite = await local("POST", "/invite", membershipWire.invite, { scopes });
    await privateWrite(resolve(values.out), JSON.stringify({ schema: 1, ...invite }), true);
    process.stdout.write(`Wrote a one-use invite to ${values.out}\n`);
  } else if (command === "approve" || command === "revoke") {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { "workspace-commands": { type: "boolean" } } });
    const workspace = values["workspace-commands"];
    if (positionals.length !== 1) {
      throw new Error(command === "approve" ? "fabric approve requires PROVIDER_ID --workspace-commands" : "fabric revoke requires PROVIDER_ID");
    }
    const id = membershipProviderId(positionals[0]);
    if (command === "approve") {
      // Every provider admits its own workspace commands, so approving itself changes nothing.
      const { enrollment } = await local("GET", "/", membershipWire.local);
      if (id === enrollment.access.id) {
        process.stdout.write(`${id} is this provider. It runs its own workspace commands without approval.\n`);
        return 0;
      }
      if (!workspace) throw new Error("fabric approve requires PROVIDER_ID --workspace-commands");
    }
    if (!await local(command === "approve" ? "PUT" : "DELETE", workspace ? `/workspace-access/${id}` : `/members/${id}`,
      workspace ? membershipWire.workspaceAccessChanged : membershipWire.revoked)) {
      throw new Error(`No ${workspace ? "matching workspace member" : "enrolled member"} ${id}`);
    }
    process.stdout.write(`${command === "approve" ? "Approved" : "Revoked"} ${id}${workspace ? " for workspace commands on this provider" : ""}\n`);
  } else if (command === "ls" || command === "route") {
    if (command === "ls" && args.length) throw new Error("fabric ls takes no arguments");
    if (command === "route" && args.length !== 1) throw new Error("Use fabric route PROVIDER");
    const { helper } = await detectRdma(nativeAssetBase);
    const probe = probeTransports(helper, defaultMemoryFloorMiB());
    const { entries, warnings } = await providerListing(home, from => discoverMembership(from, probe));
    for (const warning of warnings) process.stderr.write(`fabric: ${warning}\n`);
    const rows = entries.map(entry => ({ ...providerRow(entry.view), ...entry }));
    if (command === "route") {
      const matches = rows.filter(row => row.id === args[0] || row.name === args[0]);
      if (matches.length !== 1 || !matches[0]?.id) throw new Error("Use a unique enrolled provider name or ID from fabric ls");
      const { membership } = matches[0];
      const target = membership.registry.target(matches[0].id);
      if (!target) throw new Error("The enrolled provider is unreachable");
      const { candidates: routes, probeWaitMs } = await selectTransports(declaredLinks(membership.self), target, { probe });
      const candidates = routes.map(route => route.kind === "rocev2"
        ? { kind: route.kind, local: route.local, remote: route.remote, device: route.device, mbps: route.mbps, rttMs: route.rttMs, frameMs: route.frameMs }
        : { kind: route.kind, local: route.local, remote: route.remote, url: route.url, mbps: route.mbps, rttMs: route.rttMs, frameMs: route.frameMs });
      process.stdout.write(`${JSON.stringify({ provider: target.id, probeBudgetMs: transportProbeBudgetMs, probeWaitMs, selected: candidates[0], candidates })}\n`);
      return 0;
    }
    const fleets = rows.some(row => row.fabric !== undefined);
    process.stdout.write(`PROVIDER  STATE  ID  BACKENDS${fleets ? "  FABRIC" : ""}\n`);
    for (const { name, state, id, backends, membership, fabric } of rows) {
      process.stdout.write(`${name}  ${state}  ${id}  ${backends.join(",") || "-"}${fabric === undefined ? "" : `  ${fabric}`}\n`);
      const target = membership.registry.target(id);
      if (!target) continue;
      const advertised = target.links?.map(link => describeTransportLink(new URL(link.url).hostname, link)).join(", ");
      process.stdout.write(`  Offers ${advertised || `TCP ${target.url}`}\n`);
      const began = performance.now();
      const { candidates: routes, probeWaitMs } = await selectTransports(declaredLinks(membership.self), target, { probe });
      const used = performance.now() - began;
      const best = routes[0];
      const probed = probeWaitMs > 0 ? ` Initial probe took ${probeWaitMs.toFixed(3)} ms.` : "";
      const self = id === membership.self.id ? " This is the local provider." : "";
      if (best) process.stdout.write(`  Selects ${describeRoute(best, routes)}.${self}${probed} Lookup took ${used.toFixed(3)} ms.\n`);
      for (const route of routes.slice(1)) process.stdout.write(`  Alternate ${describeRoute(route, routes)}\n`);
    }
  } else {
    throw new Error(`Unknown membership command ${command}`);
  }
  return 0;
}

/** Listens on host:port. With fallback, a port another process now holds gives way to a fresh one. */
export async function listenTcp(server: Server, host: string, port: number, fallback: boolean): Promise<void> {
  try {
    server.listen(port, host);
    await once(server, "listening");
  } catch (error) {
    if (!fallback || !(error instanceof Error) || Reflect.get(error, "code") !== "EADDRINUSE") throw error;
    server.listen(0, host);
    await once(server, "listening");
  }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeRecord } from "@fabric/bench";
import { guestBackendKinds } from "@fabric/bench/fleet";
import { bytesPerMiB, defaultSpeedMiB, formatSpeedReport, isSpeedRow, maximumSpeedMiB } from "@fabric/bench/speed";
import type { SpeedHost, SpeedRecord, SpeedRow } from "@fabric/bench/speed";
import type { Provider } from "@fabric/bench";
import { parseSha256 } from "@fabric/contract";
import { isRecord } from "@fabric/contract/wire";
import { checkoutRoot, resultsDir } from "./build-dir.ts";
import { localMembership } from "./local-membership.ts";
import { enrolledPool } from "./membership.ts";
import { enrolledWorkspaces } from "./shell.ts";
import { resourceRefusal } from "./speed-host.ts";
import { guestLimits, guestSpeed, withCeiling } from "./speed-guest.ts";
import { measureLink } from "./speed-links.ts";
import { benchmarkLinks, describeError, parseHostDetails, remoteSpeed } from "./speed-remote.ts";
import type { SpeedPeer } from "./speed-remote.ts";
import { UsageError } from "./usage.ts";

async function speedRecord(home: string | undefined, sizeMiB: number, command: string, signal: AbortSignal): Promise<SpeedRecord> {
  const startedAt = new Date().toISOString();
  const [{ session, registry }, pool] = await Promise.all([enrolledWorkspaces(home), enrolledPool(home)]);
  await pool.registry.refresh();
  const providers: Provider[] = [];
  const hosts = new Map<string, SpeedHost>();
  const kernels = new Set<string>();
  const peers: SpeedPeer[] = [];
  const rows: SpeedRow[] = [];
  const skip = (id: string, resource: string, path: string, reason: string, host?: string) => {
    rows.push({ id, resource, path, status: "skipped", reason, doesNotShow: "No measurement for this path.", ...(host && { host }) });
  };

  for (const view of registry.list()) {
    signal.throwIfAborted();
    if (view.state === "unreachable") {
      skip(view.id, view.name, "provider availability", view.why);
      continue;
    }
    if (view.state !== "ready") continue;
    const { id, name, backends, workspaces } = view.capabilities;
    const target = registry.target(id);
    if (!target) continue;
    try {
      const { identity, loadAverage } = await pool.sampleHost(id);
      const label = providers.some(provider => provider.name === name) ? `${name} (${id})` : name;
      providers.push({ name: label, identity, load: { loadAverage }, backends: guestBackendKinds(backends) });
      const cwd = `/workspace/speed-${name}`;
      if (!workspaces.some(workspace => workspace === `speed-${name}`)) {
        skip(id, name, "provider availability", `Workspace speed-${name} is missing`);
        continue;
      }
      const sampled = parseHostDetails(await remoteSpeed(session, cwd, target).request({ op: "inspect" }, signal));
      if (sampled.host.id !== identity.id) throw new Error("Workspace host identity did not match the enrolled provider");
      hosts.set(sampled.host.id, sampled.host);
      peers.push({ view, target, cwd, ...sampled });
    } catch (error) {
      signal.throwIfAborted();
      skip(id, name, "provider availability", describeError(error));
    }
  }
  const [first, ...rest] = providers;
  if (!first) throw new Error("No enrolled provider returned a physical host identity");
  const measured = new Set<string>();
  for (const peer of peers) {
    const { id } = peer.host;
    const { name } = peer.view.capabilities;
    if (measured.has(id)) continue;
    measured.add(id);
    const headroom = resourceRefusal(peer.host);
    if (headroom) {
      skip(`${id}/resources`, "host safety preflight", name, headroom, id);
      continue;
    }
    try {
      const result = await remoteSpeed(session, peer.cwd, peer.target).request({ op: "host", sizeMiB }, signal);
      if (!Array.isArray(result) || !result.every(row => isSpeedRow(row) && row.host === id)) throw new Error("Invalid host speed values");
      rows.push(...result);
    } catch (error) {
      rows.push({ id: `${id}/host`, host: id, resource: "host ceilings", path: name, status: "failed", reason: describeError(error),
        doesNotShow: "No usable host ceiling for this run." });
    }
    for (const backend of ["wasm", "native-vm"] as const) {
      const advertised = peer.view.capabilities.backends.some(item => item.kind === backend);
      if (!advertised || (backend === "native-vm" && !peer.kvm)) {
        skip(`${id}/${backend}`, "guest CPU, memory and I/O", backend, backend === "native-vm" ? "needs KVM: native Linux guest unavailable" : "No Wasm backend", id);
        continue;
      }

      for (const op of ["sha256", "fill", "copy", "write", "readback"] as const) {
        signal.throwIfAborted();
        const label = { id: `${id}/${backend}/${op}`, host: id, resource: op, path: `${backend} ${op === "sha256" ? "CPU" : (op === "write" || op === "readback") ? "root filesystem" : "tmpfs"}` };
        const nativeFill = backend === "native-vm" && op === "fill";
        const mb = nativeFill ? Math.min(12 * 1024, sizeMiB * 6) : Math.min(sizeMiB, backend === "wasm" && op !== "sha256" ? 64 : 256);
        const ram = nativeFill ? Math.max(256, Math.ceil(mb * 20 / 12)) :
          op === "sha256" ? 256 : Math.max(256, 3 * mb + 128);
        if (ram > peer.view.capabilities.limits.maxGuestMemoryMiB || ram + 20 * 1024 > peer.host.availableMiB) {
          skip(label.id, label.resource, label.path, `Guest would need ${ram} MiB in addition to the 20 GiB host floor`, id);
          continue;
        }
        try {
          const guard = parseHostDetails(await remoteSpeed(session, peer.cwd, peer.target).request({ op: "inspect" }, signal));
          if (resourceRefusal({ ...guard.host, availableMiB: Math.max(0, guard.host.availableMiB - ram) })) {
            skip(label.id, label.resource, label.path, "Live headroom no longer covers the guest and 20 GiB floor", id);
            continue;
          }
          const result = await guestSpeed(pool, { provider: peer.target.id, backend, op, sizeMiB: mb, memoryMiB: ram,
            file: "/speed-root" }, signal);
          kernels.add(result.kernel);
          const limits = `${guestLimits(op)} Timer: ${result.timer}.`;
          if (op === "fill") rows.push({ ...label, status: "measured", bytes: result.bytes, unit: "ms", value: result.ms, doesNotShow: limits });
          else {
            const row: SpeedRow = { ...label, status: "measured", bytes: result.bytes, unit: "MiB/s", value: mb * 1000 / result.ms, doesNotShow: limits };
            rows.push(withCeiling(row, rows, `${id}/${op === "copy" ? "memory-copy" : op === "write" ? "disk-buffered-write" : op === "readback" ? "disk-buffered-read" : op}`));
          }
        } catch (error) {
          rows.push({ ...label, status: "failed", reason: describeError(error), doesNotShow: guestLimits(op) });
        }
      }
    }
    const nativePath = "native host directory mount";
    if (!peer.kvm) skip(`${id}/native-mount`, "read and write", nativePath, "needs KVM: native Linux guest unavailable", id);
    else {
      const size = Math.min(sizeMiB, 64);
      const key = `${id}/native-mount`;
      try {
        const timings = await remoteSpeed(session, peer.cwd, peer.target).request({ op: "native-mount", sizeMiB: size }, signal);
        if (!Array.isArray(timings) || timings.length !== 2) throw new Error("Native mount did not return both timings");
        const results = (["write", "read"] as const).map((op, index) => {
          const result: unknown = timings[index];
          if (!isRecord(result) || result.op !== op || result.bytes !== size * bytesPerMiB ||
              typeof result.ms !== "number" || !Number.isFinite(result.ms) || result.ms <= 0 || typeof result.timer !== "string") {
            throw new Error("Invalid native directory mount timing");
          }
          const kernel = parseSha256(result.kernel);
          if (!kernel.ok) throw new Error("Missing native directory mount kernel image");
          return { op, bytes: result.bytes, ms: result.ms, timer: result.timer, kernel: kernel.value };
        });
        for (const { op, bytes, ms, timer, kernel } of results) {
          kernels.add(kernel);
          rows.push(withCeiling({ id: `${key}/${op}`, resource: op, host: id, path: nativePath,
            status: "measured", value: size * 1000 / ms, bytes, unit: "MiB/s",
            doesNotShow: `${guestLimits(op)} Local host directory. Timer: ${timer}.` }, rows, `${id}/disk-buffered-${op}`));
        }
      } catch (error) {
        signal.throwIfAborted();
        rows.push({ id: key, resource: "read and write", host: id, path: nativePath, status: "failed",
          reason: describeError(error), doesNotShow: "A fleet export or any cross-host transfer." });
      }
    }
  }

  for (const source of peers) for (const destination of peers) {
    if (source.target.id === destination.target.id) continue;
    const pair = `${source.target.id}/${destination.target.id}`;
    const why = resourceRefusal(source.host) ?? resourceRefusal(destination.host);
    if (why) { skip(pair, "transport and mount", "link", why); continue; }
    const links = benchmarkLinks(source, destination);
    if (!links.length) { skip(pair, "transport and mount", "link", "No shared advertised IPv4 subnet"); continue; }
    for (const [index, { link, url }] of links.entries()) {
      await measureLink({ session, pool, rows, kernels, source, destination, link, url, sizeMiB,
        measureMount: index === 0, availableLinks: links.map(entry => entry.link), signal });
    }
  }

  skip("guest-to-guest", "kernel-to-kernel page fetch", "single guest spread across machines",
    "Fabric guests run on one provider and have no guest-to-guest network. The provider page-fetch rows measure the transport primitive.");
  const measurements = rows.map(row => {
    if (row.status !== "measured" || !row.path.startsWith("Wasm mounted export") || !row.link) return row;
    const { from, to, source, destination } = row.link;
    const path = row.path.endsWith("(RoCEv2)") ? "raw RoCEv2" : "TLS stream";
    const reverse = row.resource === "bulk write";
    const ceiling = rows.find(other => other.path === path && other.resource === "bulk read" && other.link &&
      (reverse ? other.link.from === to && other.link.to === from && other.link.source === destination && other.link.destination === source
        : other.link.from === from && other.link.to === to && other.link.source === source && other.link.destination === destination));
    return ceiling ? withCeiling(row, rows, ceiling.id) : row;
  });
  signal.throwIfAborted();
  const distinct = new Set(providers.map(provider => provider.identity.id)).size;
  const network = providers.length === 1 ? "none" : distinct === providers.length ? "hardware" : "local-socket";
  return {
    schema: 2, mode: "speed", startedAt, sizeMiB, network, providers: [first, ...rest], hosts: [...hosts.values()], kernels: [...kernels].sort(), measurements,
    scope: "Bounded host, link, enrolled Fabric and guest measurements on the available fleet. Rates use binary MiB.",
    method: [command,
      "Check available memory and free disk before starting. Disk scratch and temporary exports are created under FABRIC_HOME.",
      "Run host probes once per physical host, then ordinary pinned guest jobs. Test each shared advertised IPv4 link in each direction.",
      "TCP and TLS stream rates are receiver timed. Fabric reads a warm, granted export over the selected link. Page latency is sustained per-requester average; the rate combines requesters.",
      "Each 2 MiB Fabric fetch uses multiple filesystem byte frames. Raw RoCEv2 uses registered buffers. Fabric reads, mount I/O and root archive payloads are capped at 128, 64 and 256 MiB respectively."],
    doesNotShow: ["Performance after changing sizes, load, kernels or topology. A local-socket run gives no hardware network ceiling."],
  };
}

export async function speedBenchCommand(args: string[], signal: AbortSignal) {
  const { values } = parseArgs({ args, options: {
    "size-mib": { type: "string", default: String(defaultSpeedMiB) }, "local-providers": { type: "string" },
    out: { type: "string" }, json: { type: "boolean" },
  } });
  const size = Number(values["size-mib"]);
  if (!/^\d+$/.test(values["size-mib"]) || !Number.isSafeInteger(size) || size < 1 || size > maximumSpeedMiB) {
    throw new UsageError(`--size-mib must be an integer from 1 to ${maximumSpeedMiB}`);
  }
  const local = values["local-providers"] !== undefined;
  if (local && values["local-providers"] !== "2") throw new UsageError("--local-providers must be 2 for the speed benchmark");
  const directory = local ? await mkdtemp(join(tmpdir(), "fabric-speed-")) : undefined;
  const fixture = directory === undefined ? undefined : localMembership(directory);
  try {
    if (fixture) {
      const id = await fixture.up("speed-one", { "speed-speed-one": checkoutRoot });
      await fixture.join("speed-one", "speed-two", { "speed-speed-two": checkoutRoot });
      await fixture.call("speed-two", "approve", id, "--workspace-commands");
    }
    const command = `fabric bench speed --size-mib ${size}${local ? " --local-providers 2" : ""}`;
    const record = await speedRecord(fixture?.home("speed-one"), size, command, signal);
    const path = await writeRecord(record, values.out === undefined ? resultsDir : resolve(values.out));
    console.log(values.json ? JSON.stringify(record, null, 2) : formatSpeedReport(record));
    (values.json ? console.error : console.log)(`Record written to ${path}`);
    return record.measurements.some(row => row.status === "failed") ? 1 :
      record.measurements.some(row => row.status === "measured") ? 0 : 3;
  } finally {
    try { await fixture?.close(); }
    finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }
}

import { createInterface } from "node:readline";
import { packMemberModels, unpackMemberModels } from "../member-model.mjs";
import { openPeer } from "./transport.mjs";
import { routePages } from "./page-directory.mjs";

const now = () => performance.timeOrigin + performance.now();
function check(test, message) { if (!test) throw new Error(message); }
function channel(stream) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  stream.once("close", () => lines.close());
  const messages = lines[Symbol.asyncIterator]();
  return {
    send(message) { stream.write(JSON.stringify(message) + "\n"); },
    async next() {
      const item = await messages.next();
      if (!item.done) return JSON.parse(item.value);
    },
    async expect(type) {
      const m = await this.next();
      check(m?.type === type, m?.error ?? `Expected ${type} from fabric member`);
      return m;
    },
  };
}

// Runs independently of the boot CPU. A native fault can park any guest thread,
// including its Node event loop, while the directory is processing a recall.
export async function joinGroup({ transport, members, assetBase: base, onRegionOwners }, signal) {
  check(Array.isArray(members) && members.length >= 2 && members.every(m =>
    Number.isSafeInteger(m.cpus) && m.cpus > 0 && m.transport), "Each group member needs cores and a transport");
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const links = [];
  const destroy = link => { link.control.destroy(); link.paging.destroy(); };
  const abortLinks = () => links.forEach(destroy);
  stop.addEventListener("abort", abortLinks, { once: true });
  const open = async (role, transport) => {
    stop.throwIfAborted();
    const link = await openPeer(role, { ...transport, paging: "bridge" }, { base, signal: stop });
    links.push(link);
    if (stop.aborted) { destroy(link); throw stop.reason; }
    return link;
  };
  const opening = [open("secondary", transport), ...members.map(m => open("primary", m.transport))];
  let outcome, receipts;
  try {
    const [upstream, ...down] = await Promise.all(opening);
    const parent = channel(upstream.control), children = down.map(link => channel(link.control));
    const hellos = await Promise.all(children.map(c => c.expect("ready")));
    let cores = 0;
    const ranges = hellos.map((h, index) => {
      const count = members[index].cpus;
      check(h.digest === hellos[0].digest && JSON.stringify(h.policy) === JSON.stringify(hellos[0].policy) &&
        Number.isSafeInteger(h.cores) && h.cores >= count && h.cpuRanges === 1, "Incompatible kernel, policy or CPU range on member");
      const first = cores;
      cores += count;
      return { host: h.host, first, count, link: down[index].kind, paging: down[index].pagingPath };
    });
    parent.send({ ...hellos[0], cores, members: ranges, host: ranges.map(r => r.host).join(", "),
      maxMemoryMiB: Math.min(...hellos.map(h => h.maxMemoryMiB)), pageModel: Number(hellos.every(h => h.pageModel === 1)),
      modelFormat: Math.min(...hellos.map(h => h.modelFormat ?? 2)),
      observeOwnership: Number(hellos.every(h => h.observeOwnership === 1)),
      resumeControl: Number(hellos.every(h => h.resumeControl === 1)),
      jitControl: Number(hellos.every(h => h.jitControl === 1)),
      capabilities: { lz4: hellos.every(h => h.capabilities?.lz4), members: hellos.map(h => h.capabilities) } });
    await parent.expect("clock");
    const clocks = await Promise.all(children.map(async c => {
      const start = now();
      c.send({ type: "clock" });
      const sample = await c.expect("clock");
      return sample.time - (now() + start) / 2;
    }));
    parent.send({ type: "clock", time: now() });
    const requests = new Map();
    let stopping = false, primaryCpus, train = false, seeds, gathering;
    const memberModels = new Map();
    async function upstreamControl() {
      for (;;) {
        const m = await parent.next();
        if (!m) { check(stopping, "Boot CPU disconnected"); return; }
        if (m.type === "start") {
          primaryCpus ??= m.primaryCpus;
          check(primaryCpus === m.primaryCpus && m.cpus === primaryCpus + cores, "CPU request differs from admitted member layout");
          const index = ranges.findIndex(r => m.cpu >= primaryCpus + r.first && m.cpu < primaryCpus + r.first + r.count);
          check(index >= 0, "Unassigned vCPU");
          if (m.cpu === primaryCpus && m.pageModel === 1) {
            train = true;
            if (m.modelSeed) seeds = unpackMemberModels(Buffer.from(m.modelSeed, "base64"), ranges.length);
          }
          const first = m.cpu === primaryCpus + ranges[index].first;
          children[index].send({ ...m, pageModel: train && first ? 1 : undefined,
            modelSeed: first && seeds ? seeds[index].toString("base64") : undefined, memberFirst: primaryCpus + ranges[index].first, memberCount: ranges[index].count,
            epochMs: m.epochMs + clocks[index] });
        } else if (m.type === "stats-request") {
          requests.set(m.id, new Map());
          for (const child of children) child.send(m);
        } else {
          if (m.type === "page-model-request") {
            check(train && !gathering, "Unexpected group model request");
            gathering = "page-model";
          } else {
            check(m.type === "stop", "Unsupported group control request");
            stopping = true;
          }
          for (const child of children) child.send(m);
        }
      }
    }
    async function downstreamControl(child, index) {
      for (;;) {
        const m = await child.next();
        if (!m) { check(stopping, "Fabric member disconnected"); return; }
        if (m.type === "stats") {
          const results = requests.get(m.id);
          check(results && !results.has(index), "Unexpected member statistics");
          results.set(index, m.stats);
          if (results.size === children.length) {
            parent.send({ type: "stats", id: m.id, stats: { members: ranges.map((r, i) => ({ ...r, stats: results.get(i) })) } });
            requests.delete(m.id);
          }
        } else if (m.type === "page-model" || m.type === "page-model-final") {
          check(train && (m.type === gathering || (stopping && m.type === "page-model-final")), "Unexpected member model");
          const batch = memberModels.get(m.type) ?? new Map();
          check(!batch.has(index), "Duplicate member model");
          batch.set(index, Buffer.from(m.weights, "base64"));
          memberModels.set(m.type, batch);
          if (batch.size === children.length) {
            parent.send({ type: m.type, weights: packMemberModels(ranges.map((_, i) => batch.get(i))).toString("base64") });
            memberModels.delete(m.type);
            if (m.type === gathering) gathering = undefined;
          }
        } else {
          if (m.type === "cpu") check(m.cpu >= primaryCpus + ranges[index].first &&
            m.cpu < primaryCpus + ranges[index].first + ranges[index].count, "CPU event outside member range");
          else check(m.type === "console" || m.type === "error", "Unsupported member event");
          parent.send(m);
        }
      }
    }
    await Promise.all([routePages(upstream.paging, down.map(l => l.paging), stop, onRegionOwners),
      upstreamControl(), ...children.map(downstreamControl)]);
    outcome = ranges;
  } catch (error) {
    throw stop.aborted ? stop.reason : error;
  } finally {
    controller.abort();
    await Promise.allSettled(opening);
    stop.removeEventListener("abort", abortLinks);
    receipts = await Promise.all(links.map(link => link.close()));
  }
  return { members: outcome, receipts };
}

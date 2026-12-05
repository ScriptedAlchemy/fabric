import { createInterface } from "node:readline";
import { packMemberModels, unpackMemberModels } from "../../../federation/member-model.mjs";
import { needsBanks } from "../../../federation/fabric/banked.mjs";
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
export async function joinGroup({ transport, members, reserve = [], assetBase: base, onRegionOwners, onAdmission }, signal) {
  check(Array.isArray(members) && members.length >= (reserve.length ? 1 : 2) && members.every(m =>
    Number.isSafeInteger(m.cpus) && m.cpus > 0 && m.transport), "Each group member needs cores and a transport");
  const reserved = new Map();
  let next = members.reduce((total, m) => total + m.cpus, 0);
  for (const { slot, cpus } of reserve) {
    check(typeof slot === "string" && slot.length && slot.length <= 128 && !reserved.has(slot) && Number.isSafeInteger(cpus) && cpus > 0 && Number.isSafeInteger(next + cpus),
      "Each reserve needs a unique slot and a positive CPU grant");
    reserved.set(slot, { slot, first: next, count: cpus, member: members.length + reserved.size + 1, reserved: true });
    next += cpus;
  }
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
  const preparing = new Map();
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
      return { host: h.host, first, count, ...(reserved.size && { member: index + 1 }), link: down[index].kind, paging: down[index].pagingPath };
    });
    const reserveRanges = [...reserved.values()], modelRanges = [...ranges, ...reserveRanges];
    parent.send({ ...hellos[0], bankedMemory: Number(hellos.every(h => h.bankedMemory === 1)),
      companionDigest: hellos.every(h => h.companionDigest === hellos[0].companionDigest) ? hellos[0].companionDigest : undefined, cores, members: ranges, ...(reserved.size && { reserved: reserveRanges }), host: ranges.map(r => r.host).join(", "),
      maxMemoryMiB: Math.min(...hellos.map(h => h.maxMemoryMiB)), pageModel: Number(hellos.every(h => h.pageModel === 1)),
      modelFormat: Math.min(...hellos.map(h => h.modelFormat ?? 2)),
      observeOwnership: Number(hellos.every(h => h.observeOwnership === 1)),
      resumeControl: Number(hellos.every(h => h.resumeControl === 1)),
      jitControl: Number(hellos.every(h => h.jitControl === 1)),
      capabilities: { lz4: hellos.every(h => h.capabilities?.lz4), members: hellos.map(h => h.capabilities) } });
    const { digest } = await parent.expect("clock");
    async function clock(child) {
      const start = now();
      child.send({ type: "clock", digest });
      const { time } = await child.expect("clock");
      check(Number.isFinite(time), "Invalid fabric member clock");
      return time - (now() + start) / 2;
    }
    const clocks = await Promise.all(children.map(clock));
    parent.send({ type: "clock", time: now() });
    const requests = new Map(), memberModels = new Map();
    const tasks = [], fault = Promise.withResolvers();
    let stopping = false, primaryCpus, train = false, seeds, gathering, firstStart, preparePage;
    function active() { return ranges.flatMap((range, index) => range ? [index] : []); }
    const census = () => new Map(active().map(i => [i, undefined]));
    async function abortLeaf(slot, expected) {
      const spec = reserved.get(slot), candidate = preparing.get(slot);
      if (expected !== undefined && candidate?.id !== expected) return;
      check(spec && !ranges[spec.member - 1], "A running fabric member cannot roll back");
      if (!candidate) return;
      candidate.controller.abort(new Error("Fabric leaf admission cancelled"));
      await candidate.done;
    }
    async function addLeaf({ slot, transport, admissionId, signal }) {
      const spec = reserved.get(slot);
      check(spec && !stopping && firstStart && preparePage, "Unknown reserve slot or group is not running");
      const index = spec.member - 1;
      check(!ranges[index] && !preparing.has(slot), "Reserve slot is already occupied or opening");
      const local = new AbortController(), lifecycle = Promise.withResolvers();
      const joining = AbortSignal.any([stop, local.signal, ...(signal ? [signal] : [])]);
      const candidate = { id: admissionId, controller: local, done: lifecycle.promise };
      preparing.set(slot, candidate);
      let link;
      const disconnected = () => local.abort(new Error("New fabric leaf disconnected before guest CPU start"));
      function cancel() { if (link) destroy(link); }
      async function release() {
        if (preparing.get(slot) === candidate) preparing.delete(slot);
        joining.removeEventListener("abort", cancel);
        if (link) {
          for (const socket of [link.control, link.paging]) socket.off("close", disconnected).off("error", disconnected);
          destroy(link);
          await link.close().catch(() => {});
        }
        lifecycle.resolve();
      }
      try {
        joining.throwIfAborted();
        link = await openPeer("primary", { ...transport, paging: "bridge" }, { base, signal: joining });
        joining.addEventListener("abort", cancel, { once: true });
        joining.throwIfAborted();
        for (const socket of [link.control, link.paging]) socket.once("close", disconnected).once("error", disconnected);
        const child = channel(link.control), h = await child.expect("ready");
        check(h.lateAdmission === 1 && h.digest === hellos[0].digest && JSON.stringify(h.policy) === JSON.stringify(hellos[0].policy) &&
          Number.isSafeInteger(h.cores) && h.cores >= spec.count && h.cpuRanges === 1 && Number.isFinite(h.maxMemoryMiB) &&
          h.maxMemoryMiB >= firstStart.memoryMiB && typeof h.host === "string" && h.host.length &&
          (!digest || h.digest === digest || h.companionDigest === digest) && (!needsBanks(firstStart.memoryMiB) || h.bankedMemory === 1) &&
          (!firstStart.jit || h.jitControl === 1) && (!firstStart.observeOwnership || h.observeOwnership === 1) &&
          (hellos[0].policy?.compression !== "lz4" || h.capabilities?.lz4) &&
          (!train || h.pageModel === 1 && h.modelFormat === hellos[0].modelFormat), "Incompatible late fabric member");
        const offset = await clock(child), first = primaryCpus + spec.first;
        child.send({ ...firstStart, type: "prepare-member", cpu: first, cpus: primaryCpus + next, memberFirst: first,
          memberCount: spec.count, irqWordSlot: firstStart.irqWordSlot + 4 * (first - firstStart.cpu),
          pageModel: train ? 1 : undefined, modelSeed: seeds?.[index]?.toString("base64"), epochMs: firstStart.epochMs + offset });
        const [commitPage] = await Promise.all([preparePage(link.paging, spec.member, joining), child.expect("member-prepared")]);
        joining.throwIfAborted();
        const range = { ...spec, host: h.host, link: link.kind, paging: link.pagingPath };
        candidate.commit = () => {
          joining.throwIfAborted();
          commitPage();
          joining.removeEventListener("abort", cancel);
          for (const socket of [link.control, link.paging]) socket.off("close", disconnected).off("error", disconnected);
          links.push(link);
          ranges[index] = range;
          children[index] = child;
          clocks[index] = offset;
          preparing.delete(slot);
          lifecycle.resolve();
          const task = downstreamControl(child, index);
          tasks.push(task);
          task.catch(fault.reject);
        };
        joining.addEventListener("abort", () => { if (preparing.get(slot) === candidate) void release(); }, { once: true });
        return { slot, member: spec.member, identity: h.host, capabilities: h.capabilities, link: link.kind, paging: link.pagingPath, cpus: [first, first + spec.count - 1] };
      } catch (error) {
        await release();
        throw joining.aborted ? joining.reason : error;
      }
    }
    if (reserved.size) onAdmission?.({ addLeaf, abortLeaf });
    async function upstreamControl() {
      for (;;) {
        const m = await parent.next();
        if (!m) { check(stopping, "Boot CPU disconnected"); return; }
        if (m.type === "start") {
          primaryCpus ??= m.primaryCpus;
          firstStart ??= m;
          check(!stopping && primaryCpus === m.primaryCpus && m.cpus === primaryCpus + next, "CPU request differs from admitted member layout");
          const slot = reserveRanges.find(r => m.cpu >= primaryCpus + r.first && m.cpu < primaryCpus + r.first + r.count);
          if (slot && !ranges[slot.member - 1]) {
            const candidate = preparing.get(slot.slot);
            check(candidate?.commit && m.cpu === primaryCpus + slot.first, "Unprepared CPU reserve");
            candidate.commit();
          }
          const index = ranges.findIndex(r => r && m.cpu >= primaryCpus + r.first && m.cpu < primaryCpus + r.first + r.count);
          check(index >= 0, "Unassigned vCPU");
          if (m.cpu === primaryCpus && m.pageModel === 1) {
            train = true;
            if (m.modelSeed) seeds = unpackMemberModels(Buffer.from(m.modelSeed, "base64"), reserved.size ? modelRanges : ranges.length);
          }
          const first = m.cpu === primaryCpus + ranges[index].first;
          children[index].send({ ...m, pageModel: train && first ? 1 : undefined,
            modelSeed: first && seeds ? seeds[index]?.toString("base64") : undefined, memberFirst: primaryCpus + ranges[index].first, memberCount: ranges[index].count,
            epochMs: m.epochMs + clocks[index] });
        } else if (m.type === "stats-request") {
          requests.set(m.id, census());
          for (const i of active()) children[i].send(m);
        } else {
          if (m.type === "page-model-request") {
            check(train && !gathering, "Unexpected group model request");
            gathering = "page-model";
            memberModels.set(gathering, census());
          } else {
            check(m.type === "stop", "Unsupported group control request");
            stopping = true;
            await Promise.all([...preparing.keys()].map(abortLeaf));
            if (train) memberModels.set("page-model-final", census());
          }
          for (const i of active()) children[i].send(m);
        }
      }
    }
    async function downstreamControl(child, index) {
      for (;;) {
        const m = await child.next();
        if (!m) { check(stopping, "Fabric member disconnected"); return; }
        if (m.type === "stats") {
          const results = requests.get(m.id);
          check(results?.has(index) && results.get(index) === undefined, "Unexpected member statistics");
          results.set(index, m.stats);
          if (![...results.values()].includes(undefined)) {
            parent.send({ type: "stats", id: m.id, stats: { members: [...results].map(([i, stats]) => ({ ...ranges[i], stats })) } });
            requests.delete(m.id);
          }
        } else if (m.type === "page-model" || m.type === "page-model-final") {
          check(train && (m.type === gathering || (stopping && m.type === "page-model-final")), "Unexpected member model");
          const batch = memberModels.get(m.type);
          check(batch?.has(index) && batch.get(index) === undefined, "Duplicate member model");
          batch.set(index, Buffer.from(m.weights, "base64"));
          if (![...batch.values()].includes(undefined)) {
            parent.send({ type: m.type, weights: packMemberModels(modelRanges.map((_, i) => batch.get(i) ?? null), modelRanges).toString("base64") });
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
    await Promise.race([fault.promise, Promise.all([
      routePages(upstream.paging, down.map(l => l.paging), stop, onRegionOwners, prepare => { preparePage = prepare; }),
      upstreamControl(), ...children.map(downstreamControl),
    ])]);
    await Promise.all(tasks);
    outcome = active().map(i => ranges[i]);
  } catch (error) {
    throw stop.aborted ? stop.reason : error;
  } finally {
    controller.abort();
    await Promise.allSettled([...opening, ...[...preparing.values()].map(c => c.done)]);
    stop.removeEventListener("abort", abortLinks);
    receipts = await Promise.all(links.map(link => link.close()));
  }
  return { members: outcome, receipts };
}

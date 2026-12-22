import "./private-home.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSpan } from "@fabric/client/span";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { EnrolledProviderPool } from "@fabric/client/provider-pool";
import { encodeSpanPeerOpen, SpanFrameReader, spanDataBytes, spanFrameParts, spanPeerControl, spanWindowBytes, spanWire } from "@fabric/contract/span";
import { encodePeerJobReply, parsePeerJobInput, peerJobControl, peerOperation } from "@fabric/contract/peer";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { providerFixture } from "./provider-fixture.mjs";

const agent = Buffer.of(0, 255, 177);
const command = { path: "sh", argv: ["sh", "-c", "work"], env: [], cwd: "/" };
const wire = (...frames) => Buffer.concat(frames.flatMap(spanFrameParts));
const usage = { elapsedMs: 1, userMs: 2, systemMs: 3, maxRssKiB: 4 };
const sha256 = data => createHash("sha256").update(data).digest("hex");
const defer = () => Promise.withResolvers();

function openAgent(name) {
  const exit = defer();
  const inbox = [];
  const crash = () => exit.resolve({ exitCode: null, signal: 9 });
  let next = defer();
  let accept, diagnostic;
  return {
    async guest(_job, { signal, onStdin, onEvent }) {
      diagnostic = data => onEvent({ type: "output", stream: "stderr", data: Buffer.from(data) });
      accept = (...frames) => onEvent({ type: "output", stream: "stdout", data: wire(...frames) });
      const reader = new SpanFrameReader();
      let offset = 0;
      const stop = () => exit.resolve({ exitCode: null, signal: 9 });
      signal.addEventListener("abort", stop, { once: true });
      onStdin({ async write(data) {
        const at = Math.min(agent.length - offset, data.length);
        if (at) {
          assert.deepEqual(Buffer.from(data.subarray(0, at)), agent.subarray(offset, offset + at));
          offset += at;
          if (offset === agent.length) {
            await accept({ t: "hello", member: name, cpus: 2, kernel: "test", arch: "aarch64" });
          }
        }
        reader.push(data.subarray(at), frame => { inbox.push(frame); next.resolve(); });
      }, async end() { reader.finish(); exit.resolve({ exitCode: 0 }); } });
      try { return await exit.promise; }
      finally { signal.removeEventListener("abort", stop); }
    },
    diagnostic: data => diagnostic(data),
    emit: (...frames) => accept(...frames),
    async until(match) {
      for (;;) {
        const at = inbox.findIndex(match);
        if (at >= 0) return inbox.splice(at, 1)[0];
        await next.promise;
        next = defer();
      }
    },
    inbox,
    crash,
  };
}

async function topology(t, fault, { names = ["alpha", "beta"], separate = true, beforeJob, beforeInput, diagnostic, limits } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "span-stream-proof-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = await Promise.all([...names, "caller"].map(name => providerIdentity(join(directory, name, "identity"))));
  const callerKey = keys.pop();
  const [originKey] = keys;
  const key = separate ? callerKey : originKey;
  const capture = { submitter: [], caller: [], inbound: [], outbound: [], sessions: [] };
  const rosters = new Map();
  const callerReaders = new Map();
  const pairReaders = new Map();
  const inputReaders = new Map();
  const fixtures = new Map();
  const agents = new Map();
  for (const [at, name] of names.entries()) {
    const identity = keys[at];
    const agent = openAgent(name);
    agents.set(name, agent);
    const fixture = await providerFixture(t, { directory: join(directory, name), owner: key.id, startGuest: agent.guest, limits,
      async connectSpanPeer(peer, signal) {
        return fixtures.get(name).peers.connect([...fixtures.values()].find(entry => entry.key.id === peer).address, signal);
      },
      async observePeer(session, header, body, signal, handle) {
        if (header.operation === peerOperation.spanLink) {
          assert.ok(name === "alpha" ? keys.slice(1).some(key => key.id === session.peer) : session.peer === originKey.id);
          if (header.handle === spanPeerControl.frames) {
            const link = name + session.peer;
            let reader = pairReaders.get(link);
            if (!reader) pairReaders.set(link, reader = new SpanFrameReader());
            reader.push(body, frame => capture[name === "alpha" ? "inbound" : "outbound"].push(frame));
          }
          capture.sessions.push({ name, session, header });
          if (fault) return fault({ name, session, header, body, signal, handle, capture });
        }
        if (header.operation === peerOperation.job && header.handle === peerJobControl.start && beforeJob) {
          return beforeJob({ name, session, header, body, signal, handle });
        }
        if (header.operation === peerOperation.job && header.handle === peerJobControl.input) {
          assert.equal(session.peer, key.id);
          const packet = parsePeerJobInput(header.handle, header.offset, body);
          assert.ok(packet.ok && "data" in packet.value);
          let reader = inputReaders.get(name);
          if (!reader) inputReaders.set(name, reader = new SpanFrameReader());
          let skip = 0;
          if ((rosters.get(name)?.bootstrap ?? 0) < agentBytes.length) {
            const entry = rosters.get(name);
            skip = Math.min(agentBytes.length - entry.bootstrap, packet.value.data.length);
            entry.bootstrap += skip;
          }
          const frames = [];
          reader.push(packet.value.data.subarray(skip), frame => frames.push(frame));
          capture.submitter.push(...frames.map(frame => ({ name, frame })));
          await beforeInput?.(frames);
        }
        return handle();
      },
    });
    assert.equal(fixture.key.id, identity.id);
    fixtures.set(name, fixture);
  }
  const agentBytes = agent;
  const jobs = new PeerJobClient({ key });
  t.after(() => jobs.close());
  const actualOutcomes = [];
  const providers = [...fixtures].map(([name, fixture]) => ({ id: fixture.key.id, name }));
  const done = new AbortController();
  t.after(() => done.abort());
  const span = startSpan({ providers, origin: originKey.id, agent: () => agentBytes, diagnostic, startupMs: 60_000,
    signal: AbortSignal.any([t.signal, done.signal]),
    async submit(provider, io) {
      const entry = io.span.jobs.find(member => member.provider === provider.id);
      rosters.set(provider.name, { job: entry.job, bootstrap: 0 });
      const fixture = fixtures.get(provider.name);
      const job = { isolation: "guest", where: { kind: "provider", id: provider.id }, command: "agent", cpus: 2, memoryMiB: 256 };
      const result = await jobs.submit(fixture.address, { kind: "guest", id: entry.job, grant: fixture.token,
        job, mountGrants: [], stdin: true, span: io.span }, { signal: io.signal, settle: true, onAdmitted: io.admitted, onStdin: io.onStdin,
        onEvent(event) {
          if (event.type !== "output") return;
          if (event.stream === "stderr") return io.stderr(event.data);
          let reader = callerReaders.get(provider.name);
          if (!reader) callerReaders.set(provider.name, reader = new SpanFrameReader());
          reader.push(event.data, frame => capture.caller.push({ name: provider.name, frame }));
          return io.stdout(event.data);
        } });
      actualOutcomes.push({ provider, result });
      if ("outcome" in result && result.outcome.status === "done") return { receipt: result.outcome.receipt };
      return { error: result.outcome?.reason ?? result.refused?.message ?? result.lost ?? "cancelled member" };
    } });
  return { span, capture, fixtures, agents, jobs, rosters, done, actualOutcomes, owner: key.id };
}

const is = (kind, id, fd) => frame => frame.t === kind && (id === undefined || frame.id === id) && (fd === undefined || frame.fd === fd);
const take = (agent, kind, id, fd) => agent.until(is(kind, id, fd));
const routeLimit = 256;

async function finishRoot(span, run, alpha, root) {
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  assert.deepEqual((await run).exit, { status: 0 });
  const report = await span.close();
  assert.equal(report.error, undefined);
  return report;
}

// The origin's stub for a process on a lost member gets a kill, and the command that placed it runs on to its own end.
async function outlivesBeta({ span, fixtures }, run, alpha, root, id, error) {
  assert.deepEqual(await take(alpha, "exit", id), { t: "exit", id, signal: 9, lost: true });
  await alpha.until(frame => frame.t === "capacity" && frame.remote === 0);
  await alpha.emit({ t: "stub-done", id });
  const report = await finishRoot(span, run, alpha, root);
  assert.match(report.members[1].warning, error);
  assert.deepEqual(report.records.find(record => record.id === id).exit, { error: report.members[1].warning });
  for (const fixture of fixtures.values()) assert.equal(fixture.server.active.size, 0);
}

test("a dead guest releases its links and process slots while the other members work on", async t => {
  const { span, agents, fixtures } = await topology(t, undefined, { names: ["alpha", "beta", "gamma"] });
  const [alpha, beta, gamma] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const place = (target, extra) => ({ ...command, t: "spawn", root: root.id, id: randomUUID(), stdin: "null-device", target, ...extra });
  const piped = place("beta", { stdin: "stream", sockets: 7 });
  const kept = place("gamma", { stdin: "stream", sockets: 7 });
  const crowd = Array.from({ length: 200 }, () => place("beta"));
  await alpha.emit(piped, kept, ...crowd);
  await take(gamma, "spawn", kept.id);
  await take(beta, "spawn", crowd.at(-1).id);
  // One process on beta has a full output window that nobody has read.
  const data = Buffer.alloc(spanDataBytes, 7);
  for (let i = 0; i < spanWindowBytes / data.length; i++) await beta.emit({ t: "out", id: piped.id, fd: 1, data });
  await take(alpha, "out", piped.id, 1);
  beta.crash();
  for (const { id } of [piped, ...crowd]) assert.deepEqual(await take(alpha, "exit", id), { t: "exit", id, signal: 9, lost: true });
  assert.deepEqual((await alpha.until(frame => frame.t === "capacity" && frame.remote === 2)).members, ["gamma"]);
  while (fixtures.get("beta").server.active.size) await new Promise(setImmediate);
  assert.equal(fixtures.get("gamma").server.active.size, 1);

  // A stub may still write before it dies.
  await alpha.emit({ t: "closed", id: piped.id, fd: 2 }, ...[piped, ...crowd].map(({ id }) => ({ t: "stub-done", id })));
  const input = Buffer.from("still here");
  await gamma.emit({ t: "credit", id: kept.id, fd: 0, bytes: spanWindowBytes });
  await take(alpha, "credit", kept.id, 0);
  await alpha.emit({ t: "in", id: kept.id, data: input });
  assert.deepEqual(Buffer.from((await take(gamma, "in", kept.id)).data), input);
  // The origin's provider has 256 slots for placed processes. The dead guest gave all of its own back.
  const more = Array.from({ length: routeLimit - 1 }, () => place());
  await alpha.emit(...more);
  await take(gamma, "spawn", more.at(-1).id);
  for (const { id } of [kept, ...more]) await gamma.emit({ t: "stats", id, ...usage }, { t: "exit", id, status: 0 });
  for (const { id } of [kept, ...more]) assert.equal((await take(alpha, "exit", id)).status, 0);
  const report = await finishRoot(span, run, alpha, root);
  assert.deepEqual(report.members.map(member => member.warning === undefined), [true, false, true]);
});

test("two members lost at once leave a third to finish its work", async t => {
  const { span, agents } = await topology(t, undefined, { names: ["alpha", "beta", "gamma", "delta"] });
  const [alpha, beta, gamma, delta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const [first, second, third] = ["beta", "gamma", "delta"].map(target => ({ ...command, t: "spawn", root: root.id, id: randomUUID(), stdin: "null-device", target }));
  await alpha.emit(first, second, third);
  await Promise.all([take(beta, "spawn"), take(gamma, "spawn"), take(delta, "spawn")]);
  beta.crash();
  gamma.crash();
  for (const { id } of [first, second]) assert.equal((await take(alpha, "exit", id)).lost, true);
  await delta.emit({ t: "stats", id: third.id, ...usage }, { t: "exit", id: third.id, status: 0 });
  assert.equal((await take(alpha, "exit", third.id)).status, 0);
  const report = await finishRoot(span, run, alpha, root);
  assert.deepEqual(report.members.map(member => member.warning === undefined), [true, false, false, true]);
});

for (const separate of [false, true]) {
  test("placed Span streams and credits bypass the " + (separate ? "separate" : "colocated") + " caller", async t => {
    const { span, agents, capture, actualOutcomes, fixtures } = await topology(t, undefined, { separate });
    const [alpha, beta] = agents.values();
    const output = [];
    const run = span.run(command, { output: (fd, data) => output.push([fd, Buffer.from(data)]) });
    const root = await take(alpha, "spawn");
    const id = randomUUID();
    await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
    assert.equal((await take(beta, "spawn", id)).root, root.id);
    const stdout = Buffer.alloc(spanDataBytes, 0x00);
    const stderr = Buffer.from([0xfe, 0xff, 0x0a, 0x00]);
    for (let count = 0; count < spanWindowBytes / spanDataBytes; count++) {
      await beta.emit({ t: "out", id, fd: 1, data: stdout });
    }
    await beta.emit({ t: "out", id, fd: 2, data: stderr });
    assert.deepEqual(Buffer.from((await take(alpha, "out", id, 2)).data), stderr);
    assert.ok(!capture.outbound.some(is("credit", id, 1)), "a held descriptor grants no credit");
    await alpha.emit({ t: "credit", id, fd: 2, bytes: stderr.length });
    assert.equal((await take(beta, "credit", id, 2)).bytes, stderr.length);
    const digest = createHash("sha256");
    for (let count = 0; count < spanWindowBytes / spanDataBytes; count++) digest.update((await take(alpha, "out", id, 1)).data);
    await alpha.emit({ t: "credit", id, fd: 1, bytes: spanWindowBytes }, { t: "closed", id, fd: 2 }, { t: "signal", id, signal: 15 });
    assert.equal((await take(beta, "credit", id, 1)).bytes, spanWindowBytes);
    await take(beta, "closed", id, 2);
    assert.equal((await take(beta, "signal", id)).signal, 15);
    await beta.emit({ t: "stats", id, ...usage }, { t: "exit", id, signal: 15 });
    assert.equal((await take(alpha, "exit", id)).signal, 15);
    await alpha.emit({ t: "stub-done", id });
    const rootStdout = Buffer.from(digest.digest("hex") + "\n");
    const rootStderr = Buffer.from(sha256(stderr) + "\n");
    await alpha.emit({ t: "out", id: root.id, fd: 1, data: rootStdout }, { t: "out", id: root.id, fd: 2, data: rootStderr },
      { t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
    const result = await run;
    assert.deepEqual(result.exit, { status: 0 });
    assert.deepEqual(output, [[1, rootStdout], [2, rootStderr]]);
    const records = result.records;
    assert.deepEqual(records.map(record => [record.provider.name, record.id, record.exit]), [["beta", id, { signal: 15 }], ["alpha", root.id, { status: 0 }]]);
    assert.ok(capture.inbound.some(is("seal", id)));
    assert.equal(capture.inbound.filter(is("out", id, 1)).reduce((sum, frame) => sum + frame.data.length, 0), spanWindowBytes);
    assert.equal(capture.outbound.filter(is("credit", id)).reduce((sum, frame) => sum + frame.bytes, 0), spanWindowBytes + stderr.length);
    const crossed = [...capture.submitter, ...capture.caller].filter(({ frame }) => frame.id === id).map(({ frame }) => frame.t);
    assert.ok(crossed.length > 0);
    assert.ok(crossed.every(kind => ["spawn", "placed", "stats", "exit"].includes(kind)), crossed);
    const report = await span.close();
    assert.equal(report.error, undefined);
    for (const member of report.members) {
      const peer = [...fixtures.values()].find(fixture => fixture.key.id !== member.provider.id);
      const transfer = member.transfers.find(transfer => transfer.kind === "span-link");
      assert.equal(transfer.peer, peer.key.id);
      assert.equal(transfer.protocol, "tls");
      assert.deepEqual(transfer.links, [{ sender: "127.0.0.1", receiver: "127.0.0.1" }]);
    }
    assert.ok(actualOutcomes.every(({ result }) => result.outcome?.stdout === ""));
  });
}

for (const separate of [false, true]) {
  test(`placed socket stdio carries input, credit and EOF for a ${separate ? "separate" : "colocated"} caller`, async t => {
    const { span, agents, capture } = await topology(t, undefined, { separate });
    const [alpha, beta] = agents.values();
    const run = span.run(command);
    const root = await take(alpha, "spawn");
    const id = randomUUID();
    await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "stream", sockets: 7 });
    assert.equal((await take(beta, "spawn", id)).sockets, 7);
    const data = Buffer.of(0, 128, 255);
    await beta.emit({ t: "credit", id, fd: 0, bytes: data.length });
    assert.equal((await take(alpha, "credit", id, 0)).bytes, data.length);
    await alpha.emit({ t: "in", id, data }, { t: "in-end", id });
    assert.deepEqual(Buffer.from((await take(beta, "in", id)).data), data);
    await take(beta, "in-end", id);
    await beta.emit({ t: "out", id, fd: 2, data }, { t: "out-end", id, fd: 2 }, { t: "in-end", id });
    assert.deepEqual(Buffer.from((await take(alpha, "out", id, 2)).data), data);
    await take(alpha, "out-end", id, 2);
    await take(alpha, "in-end", id);
    await alpha.emit({ t: "credit", id, fd: 2, bytes: data.length });
    await take(beta, "credit", id, 2);
    await beta.emit({ t: "out-end", id, fd: 1 }, { t: "stats", id, ...usage }, { t: "exit", id, status: 17 });
    await take(alpha, "out-end", id, 1);
    assert.equal((await take(alpha, "exit", id)).status, 17);
    await alpha.emit({ t: "stub-done", id }, { t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
    assert.deepEqual((await run).exit, { status: 0 });
    const caller = [...capture.submitter, ...capture.caller].filter(({ frame }) => frame.id === id);
    assert.ok(caller.every(({ frame }) => ["spawn", "placed", "stats", "exit"].includes(frame.t)));
    const report = await span.close();
    assert.equal(report.error, undefined);
    const [atOrigin, atTarget] = ["alpha", "beta"].map(name =>
      report.members.find(member => member.provider.name === name).transfers.find(transfer => transfer.kind === "span-link"));
    assert.equal(atOrigin.sent.stdin, data.length);
    assert.equal(atTarget.received.stdin, data.length);
    assert.equal(atOrigin.received.credit, 0);
    assert.equal(atTarget.sent.credit, 0);
    assert.equal(atOrigin.sent.credit, data.length);
    assert.equal(atTarget.received.credit, data.length);
  });
}

for (const [name, sender, frames, error] of [
  ["input beyond credit", 0, id => [{ t: "in", id, data: Buffer.of(1) }], /input exceeded its Span credit/],
  ["input in the output direction", 1, id => [{ t: "in", id, data: Buffer.of(1) }], /Invalid target Span agent frame in/],
  ["output after EOF", 1, id => [{ t: "out-end", id, fd: 1 }, { t: "out", id, fd: 1, data: Buffer.of(1) }], /sent data after EOF/],
]) {
  test(`a placed socket stream refuses ${name}`, async t => {
    const built = await topology(t);
    const { span, agents } = built;
    const [alpha, beta] = agents.values();
    const run = span.run(command);
    const root = await take(alpha, "spawn");
    const id = randomUUID();
    await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "stream", sockets: 7 });
    await take(beta, "spawn", id);
    await [alpha, beta][sender].emit(...frames(id));
    if (sender === 1) return outlivesBeta(built, run, alpha, root, id, error);
    assert.match((await run).exit.error, error);
    await span.ended();
  });
}

test("an unanswered placed start loses only its member, with no replay", async t => {
  const started = defer(), withheld = defer();
  const built = await topology(t, async call => {
    const { capture } = call;
    const outcome = await call.handle();
    if (call.name === "beta" && call.header.handle === spanPeerControl.frames && capture.outbound.some(is("spawn"))) {
      await started.promise;
      call.session.frames.close(new Error("lost dispatch acknowledgement"));
      await withheld.promise;
    }
    return outcome;
  });
  const { span, agents, capture, actualOutcomes } = built;
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  await take(beta, "spawn", id);
  started.resolve();
  await outlivesBeta(built, run, alpha, root, id, /Span provider link/);
  withheld.resolve();
  assert.equal(capture.outbound.filter(is("spawn", id)).length, 1);
  assert.equal(beta.inbox.filter(is("spawn", id)).length, 0);
  assert.equal(alpha.inbox.filter(frame => frame.t === "exit" && frame.id === id && frame.neverStarted).length, 0);
  assert.equal(actualOutcomes.length, 2);
});

test("an enrolled peer cannot bind a Span pair to another submitter or job", async t => {
  const attempting = defer(), release = defer();
  let held = false;
  const { span, fixtures, rosters, owner } = await topology(t, async call => {
    if (call.name === "alpha" && call.header.handle === spanPeerControl.open && !held) {
      held = true;
      attempting.resolve(call);
      await release.promise;
    }
    return call.handle();
  });
  const legitimate = await attempting.promise;
  const [alpha, beta] = fixtures.values();
  const pair = await beta.peers.connect(alpha.address, t.signal);
  const open = { origin: rosters.get("alpha").job, target: rosters.get("beta").job, owner };
  for (const input of [{ ...open, owner: beta.key.id }, { ...open, target: randomUUID() }]) {
    const request = { operation: peerOperation.spanLink, stream: pair.frames.newStream(), handle: spanPeerControl.open, body: encodeSpanPeerOpen(input) };
    await assert.rejects(pair.frames.exchange(request, t.signal), /errno (2|22)/);
  }
  release.resolve();
  assert.equal(legitimate.session.peer, beta.key.id);
  assert.equal((await span.ready()).length, 2);
  assert.equal((await span.close()).error, undefined);
});

for (const phase of ["before-bind", "after-bind", "stalled-output"]) {
  test("Span loses the pair during " + phase + " without replay", async t => {
    const reached = defer();
    let dropped = false;
    const built = await topology(t, async call => {
      const { capture } = call;
      const opening = call.header.handle === spanPeerControl.open;
      if (!dropped && phase === "before-bind" && opening) {
        dropped = true;
        call.session.frames.close(new Error("link cut before binding"));
        return {};
      }
      const reply = await call.handle();
      if (!dropped && phase === "after-bind" && opening && !reply.error) {
        dropped = true;
        call.session.frames.close(new Error("link cut after binding"));
      }
      if (!dropped && phase === "stalled-output" && call.name === "alpha" && capture.inbound.some(is("out"))) reached.resolve(call.session);
      return reply;
    });
    const { span, agents, capture, fixtures } = built;
    const run = span.run(command);
    if (phase === "stalled-output") {
      const [alpha, beta] = agents.values();
      const root = await take(alpha, "spawn");
      const id = randomUUID();
      await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
      await take(beta, "spawn", id);
      const data = Buffer.alloc(spanDataBytes, 17);
      for (let i = 0; i < spanWindowBytes / data.length; i++) await beta.emit({ t: "out", id, fd: 1, data });
      const pair = await reached.promise;
      await take(alpha, "out", id, 1);
      assert.ok(!capture.outbound.some(is("credit", id)));
      pair.frames.close(new Error("direct link interrupted while output is stalled"));
      assert.equal(capture.outbound.filter(is("spawn", id)).length, 1);
      return outlivesBeta(built, run, alpha, root, id, /Span provider link/);
    }
    const result = await run;
    assert.match(result.exit.error, /Span provider link/);
    await span.ended();
    assert.ok(!capture.submitter.some(({ frame }) => frame.t === "spawn"));
    for (const fixture of fixtures.values()) assert.equal(fixture.server.active.size, 0);
  });
}

test("a placed descriptor cannot exceed its 1 MiB credit while the other descriptor can return credit", async t => {
  const built = await topology(t);
  const { span, agents, capture } = built;
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  await take(beta, "spawn", id);
  const data = Buffer.alloc(spanDataBytes);
  for (let i = 0; i < spanWindowBytes / data.length; i++) await beta.emit({ t: "out", id, fd: 1, data });
  await beta.emit({ t: "out", id, fd: 2, data });
  await take(alpha, "out", id, 2);
  await alpha.emit({ t: "credit", id, fd: 2, bytes: data.length });
  assert.equal((await take(beta, "credit", id, 2)).bytes, data.length);
  await beta.emit({ t: "out", id, fd: 1, data: data.subarray(0, 1) });
  await outlivesBeta(built, run, alpha, root, id, /output exceeded its Span credit|Span provider link/);
  assert.ok(!capture.outbound.some(is("credit", id, 1)));
});

for (const admit of [false, true]) {
  test("Span cleans up when the caller connection closes " + (admit ? "after" : "before") + " admission", async t => {
    const reached = defer(), release = defer();
    const { span, fixtures, capture } = await topology(t, undefined, { async beforeJob(call) {
      if (call.name !== "beta") return call.handle();
      const reply = admit ? await call.handle() : undefined;
      reached.resolve(call.session);
      await release.promise;
      return reply ?? call.handle();
    } });
    const connection = await reached.promise;
    connection.frames.close(new Error("caller disconnected"));
    release.resolve();
    const ready = await span.ready();
    assert.match(ready.error, /beta|provider link/);
    await span.ended();
    assert.ok(!capture.submitter.some(({ frame }) => frame.t === "spawn"));
    for (const fixture of fixtures.values()) assert.equal(fixture.server.active.size, 0);
  });
}

test("cancelling an unconfirmed Span submission waits for the admitted guest to stop", async t => {
  const admitted = defer(), reply = defer(), cancelled = defer(), stopped = defer();
  const directory = await mkdtemp(join(tmpdir(), "span-start-proof-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await providerFixture(t, { directory, connectSpanPeer: async () => assert.fail("one member needs no peer"),
    async observePeer(_session, header, _body, _signal, handle) {
      if (header.handle !== peerJobControl.start || header.operation !== peerOperation.job) return handle();
      const result = await handle();
      admitted.resolve();
      await reply.promise;
      return result;
    }, async startGuest(_job, { signal }) {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve();
      await stopped.promise;
      return { exitCode: null, signal: 9 };
    },
  });
  const client = fixture.client();
  const id = randomUUID();
  const stop = new AbortController();
  const result = client.submit(fixture.address, { kind: "guest", id, grant: fixture.token, mountGrants: [], stdin: true,
    job: { isolation: "guest", where: { kind: "provider", id: fixture.key.id }, command: "agent", cpus: 1, memoryMiB: 256 },
    span: { jobs: [{ provider: fixture.key.id, job: id }], agentBytes: agent.length },
  }, { signal: stop.signal, onEvent: () => {}, settle: true });
  const rejected = assert.rejects(result, /caller cancelled/);
  await admitted.promise;
  stop.abort(new Error("caller cancelled"));
  await cancelled.promise;
  assert.equal(await Promise.race([result.catch(() => "ended"), Promise.resolve("stopping")]), "stopping");
  assert.equal(fixture.server.active.size, 1);
  reply.resolve();
  stopped.resolve();
  await rejected;
  assert.equal(fixture.server.active.size, 0);
});

test("a stub lost before the placement reaches its provider never forks on the target", async t => {
  const selected = defer(), dispatch = defer();
  const { span, agents, capture } = await topology(t, undefined, { async beforeInput(frames) {
    const placed = frames.find(is("placed"));
    if (!placed) return;
    selected.resolve(placed.id);
    await dispatch.promise;
  } });
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  assert.equal(await selected.promise, id);
  await alpha.emit({ t: "signal", id, signal: 9 }, { t: "closed", id, fd: 1 }, { t: "closed", id, fd: 2 }, { t: "stub-done", id });
  dispatch.resolve();
  const skipped = await take(beta, "skip", id);
  assert.equal(skipped.root, root.id);
  await beta.emit({ t: "exit", id, signal: 9 });
  assert.equal((await take(alpha, "exit", id)).signal, 9);
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  const report = await span.close();
  assert.deepEqual((await run).exit, { status: 0 });
  assert.equal(report.error, undefined);
  assert.ok(report.records.some(record => record.id === id && record.exit.signal === 9));
  assert.ok(!capture.outbound.some(is("spawn", id)));
});

test("the last diagnostic cannot strand a cancelled Span after the guest exits", async t => {
  const held = defer(), entered = defer();
  const { span, agents, fixtures, done, actualOutcomes } = await topology(t, undefined, {
    diagnostic() { entered.resolve(); return held.promise; },
  });
  const [alpha] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  assert.deepEqual((await run).exit, { status: 0 });
  await alpha.diagnostic("last tally");
  await entered.promise;
  const close = span.close();
  const cancelled = assert.rejects(close, /stop observing/);
  while ([...fixtures.values()].some(fixture => fixture.server.active.size)) await new Promise(setImmediate);
  done.abort(new Error("stop observing"));
  await cancelled;
  await span.ended();
  assert.equal(actualOutcomes.length, 2);
  held.resolve();
});

test("a detached producer's final output and seal reach the origin during close", async t => {
  const arrived = defer(), draining = defer(), release = defer();
  const { span, agents, capture } = await topology(t, async call => {
    if (call.name === "alpha" && call.header.handle === spanPeerControl.frames) {
      arrived.resolve();
      await release.promise;
    }
    if (call.name === "beta" && call.header.handle === spanPeerControl.end) draining.resolve();
    return call.handle();
  });
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  await take(beta, "spawn", id);
  const data = Buffer.from("last bytes");
  await beta.emit({ t: "out", id, fd: 1, data }, { t: "stats", id, ...usage }, { t: "exit", id, status: 0 });
  await arrived.promise;
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  await run;
  const close = span.close();
  await draining.promise;
  assert.ok(!capture.caller.some(entry => is("exit", id)(entry.frame)));
  release.resolve();
  const report = await close;
  assert.equal(report.error, undefined);
  assert.deepEqual(Buffer.from(alpha.inbox.find(is("out", id, 1))?.data ?? []), data);
  assert.deepEqual(report.records.find(entry => entry.id === id).exit, { status: 0 });
});

async function placedExitWithOutput(t, outcome) {
  const id = randomUUID();
  const exit = { t: "exit", id, ...outcome };
  const sentExit = defer();
  const { span, agents, capture } = await topology(t, undefined, { beforeInput(frames) {
    if (frames.some(is("exit", id))) sentExit.resolve();
  } });
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  await take(beta, "spawn", id);
  await beta.emit({ t: "out", id, fd: 1, data: Buffer.from("abc") },
    { t: "out", id, fd: 2, data: Buffer.from("def") },
    { t: "stats", id, ...usage }, exit);
  await sentExit.promise;

  async function checkExitAfterRoundTrip(expected) {
    await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.of(1) });
    await take(alpha, "credit", root.id, 1);
    assert.deepEqual(alpha.inbox.filter(is("exit", id)), expected);
  }
  async function close(expectedCredit) {
    await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
    assert.deepEqual((await run).exit, { status: 0 });
    const report = await span.close();
    assert.equal(report.error, undefined);
    assert.equal(capture.outbound.filter(is("retire", id)).length, 1);
    const [origin, target] = report.members.map(member => member.transfers.find(entry => entry.kind === "span-link"));
    assert.equal(origin.sent.credit, expectedCredit);
    assert.deepEqual(target.received, origin.sent);
  }
  return { id, exit, alpha, capture, checkExitAfterRoundTrip, close };
}

for (const [finish, fd, outcome] of [
  ["credit", 1, { status: 0 }],
  ["credit", 2, { signal: 15 }],
  ["closed", 2, { status: 7 }],
  ["stub-done", 1, { signal: 9 }],
]) {
  test(`a placed ${"signal" in outcome ? "signal" : "status"} exit with outstanding output on fd ${fd} handles ${finish}`, async t => {
    const { id, exit, alpha, capture, checkExitAfterRoundTrip, close } = await placedExitWithOutput(t, outcome);
    await checkExitAfterRoundTrip([]);
    assert.deepEqual(alpha.inbox.find(is("stats", id)), { t: "stats", id, ...usage });
    await alpha.emit({ t: "credit", id, fd, bytes: 2 }, { t: "credit", id, fd: 3 - fd, bytes: 3 });
    await checkExitAfterRoundTrip([]);
    if (finish !== "stub-done") {
      await alpha.emit(finish === "closed" ? { t: "closed", id, fd } : { t: "credit", id, fd, bytes: 1 });
      await checkExitAfterRoundTrip([exit]);
    }
    await alpha.emit({ t: "stub-done", id });
    // The origin counts the process until it hears of its exit, whether or not a stub is left to take it.
    await checkExitAfterRoundTrip([exit]);
    await close(finish === "credit" ? 6 : 5);
    if (finish === "closed") assert.ok(capture.outbound.some(is("closed", id, fd)));
  });
}

for (const [name, outcome, arrives] of [
  ["a kill", { signal: 9 }],
  ["a kill that came after it ended", { status: 0 }],
  ["a kill before it could start", { error: "no such file", neverStarted: true }, { signal: 9, lost: true }],
]) {
  test(`the origin hears how a placed process ended when its stub went first: ${name}`, async t => {
    const { span, agents, capture } = await topology(t);
    const [alpha, beta] = agents.values();
    const run = span.run(command);
    const root = await take(alpha, "spawn");
    const id = randomUUID();
    await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
    await take(beta, "spawn", id);
    // What the origin agent sends when its stub is killed.
    await alpha.emit({ t: "signal", id, signal: 9 }, { t: "closed", id, fd: 1 }, { t: "closed", id, fd: 2 }, { t: "stub-done", id });
    await take(beta, "closed", id, 2);
    await beta.emit(...(outcome.neverStarted ? [] : [{ t: "stats", id, ...usage }]), { t: "exit", id, ...outcome });
    assert.deepEqual(await take(alpha, "exit", id), { t: "exit", id, ...(arrives ?? outcome) });
    await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
    assert.deepEqual((await run).exit, { status: 0 });
    assert.equal((await span.close()).error, undefined);
    assert.equal(alpha.inbox.filter(is("exit", id)).length, 0);
    assert.equal(capture.outbound.filter(is("retire", id)).length, 1);
  });
}

test("a placed process loss reaches the stub with output still unacknowledged", async t => {
  const { id, alpha, checkExitAfterRoundTrip, close } = await placedExitWithOutput(t, { error: "lost process" });
  await checkExitAfterRoundTrip([{ t: "exit", id, signal: 9, lost: true }]);
  await alpha.emit({ t: "stub-done", id });
  await close(0);
});

test("a failed direct link close is reported against its member even after the root exits", async t => {
  const { span } = await topology(t, async call => {
    const result = await call.handle();
    if (call.header.handle === spanPeerControl.end && !call.header.requested) return { error: 5 };
    return result;
  });
  assert.equal((await span.ready()).length, 2);
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.match(report.members[1].warning, /beta.*Span provider link/);
});

test("the provider refuses a partial final frame on the direct link", async t => {
  const { span, agents } = await topology(t, async call => {
    if (call.name === "alpha" && call.header.handle === spanPeerControl.frames) {
      call.body.fill(32);
      call.body[0] = 123;
    }
    return call.handle();
  });
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  await take(beta, "spawn", id);
  await beta.emit({ t: "stats", id, ...usage }, { t: "exit", id, status: 0 });
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  await run;
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.match(report.members[1].warning, /beta.*Span provider link/);
});

test("a full provider refuses only the new exec before it starts", async t => {
  const { span, agents, capture } = await topology(t);
  const [alpha, beta] = agents.values();
  const run = span.run(command);
  const root = await take(alpha, "spawn");
  const children = Array.from({ length: 257 }, () => ({ ...command, t: "spawn", root: root.id, id: randomUUID(), stdin: "null-device" }));
  await alpha.emit(...children);
  const refused = await Promise.race([take(alpha, "exit", children.at(-1).id), span.ended()]);
  assert.equal(refused?.neverStarted, true);
  assert.match(refused.error, /no free process stream windows/);
  await take(beta, "spawn", children[255].id);
  assert.equal(capture.outbound.filter(is("spawn")).length, 256);
  for (const { id } of children.slice(0, 256)) {
    await beta.emit({ t: "stats", id, ...usage }, { t: "exit", id, status: 0 });
  }
  await take(alpha, "exit", children[255].id);
  await alpha.emit({ t: "stats", id: root.id, ...usage }, { t: "exit", id: root.id, status: 0 });
  assert.deepEqual((await run).exit, { status: 0 });
  assert.equal((await span.close()).error, undefined);
});

test("an unconfirmed dispatch loses its member once while the peer session still answers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const held = defer(), dispatched = defer();
  const { span, agents, capture, fixtures } = await topology(t, async call => {
    // Beta never hears that the origin gave up on the link, so only the caller can end its guest.
    if (call.name === "beta" && call.header.handle === spanPeerControl.end) return {};
    const result = await call.handle();
    if (call.name === "beta" && call.header.handle === spanPeerControl.frames && call.capture.outbound.some(is("spawn"))) {
      dispatched.resolve(call.session);
      await held.promise;
    }
    return result;
  }, { limits: { maxSeconds: 180 } });
  const [alpha, beta] = agents.values();
  const controller = new AbortController();
  const run = span.run(command, { signal: controller.signal });
  const root = await take(alpha, "spawn");
  const id = randomUUID();
  await alpha.emit({ ...command, t: "spawn", root: root.id, id, stdin: "null-device" });
  const session = await dispatched.promise;
  await take(beta, "spawn", id);
  const cancelled = assert.rejects(run, /cancel the command/);
  controller.abort(new Error("cancel the command"));
  await take(alpha, "signal", root.id);
  await session.frames.exchange({ operation: peerOperation.echo, stream: session.frames.newStream() }, t.signal);
  t.mock.timers.tick(45_000);
  assert.equal((await take(alpha, "exit", id)).lost, true);
  while (fixtures.get("beta").server.active.size) await new Promise(setImmediate);
  await alpha.emit({ t: "stub-done", id }, { t: "exit", id: root.id, signal: 9 });
  await cancelled;
  assert.equal(session.frames.signal.aborted, false);
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.match(report.members[1].warning, /Span provider link.*timed out/);
  assert.equal(capture.outbound.filter(is("spawn", id)).length, 1);
  assert.ok(!alpha.inbox.some(frame => frame.id === id && frame.neverStarted));
  for (const fixture of fixtures.values()) assert.equal(fixture.server.active.size, 0);
  held.resolve();
});

test("a missing final pair acknowledgement loses only that member on an otherwise live session", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = defer(), release = defer();
  const { span, fixtures } = await topology(t, async call => {
    const reply = await call.handle();
    if (call.header.handle === spanPeerControl.end && !call.header.requested) {
      sent.resolve(call.session);
      await release.promise;
    }
    return reply;
  }, { limits: { maxSeconds: 180 } });
  await span.ready();
  const close = span.close();
  const session = await sent.promise;
  await session.frames.exchange({ operation: peerOperation.echo, stream: session.frames.newStream() }, t.signal);
  t.mock.timers.tick(45_000);
  const report = await close;
  assert.equal(report.error, undefined);
  assert.match(report.members[1].warning, /Span provider link.*timed out/);
  assert.equal(session.frames.signal.aborted, false);
  release.resolve();
  for (const fixture of fixtures.values()) assert.equal(fixture.server.active.size, 0);
});

for (const [build, sizing] of [["older", "fixed"], ["updated", "fixed"], ["older", "maximum"], ["updated", "maximum"]]) {
  test(`a ${sizing}-size member meets a Span stream format from an ${build} build once and starts no guest`, async t => {
    let submissions = 0, started = 0;
    const fixture = await providerFixture(t, { startGuest() { started++; return {}; },
      observePeer(_session, header, _body, _signal, handle) {
        if (header.operation !== peerOperation.job || header.handle !== peerJobControl.start) return handle();
        submissions++;
        // A build from before the format had a number refuses the field it does not know, in these words.
        return build === "updated" ? handle() : { body: encodePeerJobReply({ refused: { status: 400, name: "BadRequest",
          message: "$.span.wire: Field is not valid here.", host: "beta" } }) };
      } });
    const { capabilities, offer } = await fixture.view();
    if (sizing === "maximum") capabilities.backends.push({ kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "b".repeat(64) });
    const registry = { refresh: async () => {}, list: () => [{ state: "ready", capabilities, offer: { ...offer, at: Date.now() } }], target: () => fixture.address };
    const pool = new EnrolledProviderPool(registry, { grant: async () => fixture.token }, fixture.key);
    const id = randomUUID();
    const [result] = await pool.schedule([{ isolation: "guest", where: { kind: "provider", id: fixture.key.id }, command: "agent", cpus: 1, memoryMiB: 256,
      ...(sizing === "maximum" && { backend: "native-vm" }) }], {
      deadlineMs: 5_000, signal: t.signal, onStdin() {},
      ...(sizing === "maximum" && { maxSpanResources: async () => ({ cpus: 1, memoryMiB: 256 }) }),
      span: { jobs: [{ provider: fixture.key.id, job: id }, { provider: `SHA256:${"b".repeat(64)}`, job: randomUUID() }], agentBytes: 1,
        wire: build === "updated" ? spanWire + 1 : spanWire } });
    assert.equal(result.outcome.status, "refused");
    assert.match(result.outcome.reason.providers[0].why, /Fabric version relays Span streams in another format/);
    assert.equal(submissions, 1, "waiting cannot change a provider's build");
    assert.equal(started, 0);
  });
}

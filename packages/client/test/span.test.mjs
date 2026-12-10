import assert from "node:assert/strict";
import test from "node:test";
import { runSpan } from "@fabric/client/span";
import { parseSpanFrame, spanDataBytes, spanFrameBytes, spanWindowBytes } from "@fabric/contract/span";

const agent = Buffer.of(127, 69, 76, 70, 0, 255);
const command = { path: "/bin/sh", argv: ["/bin/sh", "-ec", "exit 7"], env: ["PATH=/bin"], cwd: "/" };
const stats = { userMs: 4.25, systemMs: 2, maxRssKiB: 64 };

function scripted(t, cpus, options) {
  const members = new Map(Object.entries(cpus).map(([name, cpus]) => {
    const boot = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const incoming = [];
    let waiter;
    let io;
    let endCount = 0;
    const provider = { name, id: name.toUpperCase() };
    const emit = frame => io.stdout(Buffer.from(JSON.stringify(frame) + "\n"));
    const receipt = { provider, placement: { onlineCpus: cpus },
      backend: { kind: "wasm", wasmKernel: "a".repeat(64), cost: "emulated", jit: true }, transfers: [] };
    return [name, {
      provider,
      get endCount() { return endCount; },
      async next() {
        if (incoming.length) return incoming.shift();
        assert.equal(waiter, undefined, "only one reader");
        waiter = Promise.withResolvers();
        return waiter.promise;
      },
      get pending() { return incoming.length; },
      blockWrite: undefined,
      endWith: undefined,
      stopped: finished.promise,
      finish(result = { receipt }) { finished.resolve(result); },
      async hello() {
        await boot.promise;
        const line = Buffer.from(JSON.stringify({ t: "hello", member: `${name}-linux`, cpus, kernel: "7.3.4", arch: "aarch64" }) + "\n");
        await io.stdout(line.subarray(0, 6));
        await io.stdout(line.subarray(6));
      },
      emit,
      raw: bytes => io.stdout(bytes),
      async exit(id, fields) {
        await emit({ t: "stats", id, ...stats });
        await emit({ t: "exit", id, ...fields });
      },
      start(stream) {
        io = stream;
        let loaded = false;
        const abort = () => finished.resolve({ error: "cancelled by hub" });
        io.signal.addEventListener("abort", abort, { once: true });
        io.onStdin({
          write: async bytes => {
            if (!loaded) {
              assert.deepEqual(Buffer.from(bytes), agent, "exactly the agent before hello");
              loaded = true;
              boot.resolve();
              return;
            }
            const frame = parseSpanFrame(Buffer.from(bytes).subarray(0, -1));
            if (waiter) {
              const ready = waiter;
              waiter = undefined;
              ready.resolve(frame);
            } else incoming.push(frame);
            await this.blockWrite?.(frame);
          },
          end: async () => { endCount++; finished.resolve(this.endWith ?? { receipt }); },
        });
        return finished.promise.finally(() => io.signal.removeEventListener("abort", abort));
      },
    }];
  }));
  const providers = [...members.values()].map(member => member.provider);
  const result = runSpan({
    providers, origin: providers[0].id, command, agent: () => agent,
    submit: (provider, io) => members.get(provider.name).start(io),
    signal: t.signal, startupMs: 60_000, ...options,
  });
  return { members, result };
}

function spawn(id) {
  return { t: "spawn", id, path: "/bin/cat", argv: ["/bin/cat"], env: ["PATH=/bin"], cwd: "/" };
}

test("span waits for hello, places by free vCPUs and relays binary streams and signals by process ID", async t => {
  const input = Buffer.of(97, 0, 98, 255);
  const data = input.toString("base64");
  const inputPulled = Promise.withResolvers();
  const inputRelease = Promise.withResolvers();
  const outputEntered = Promise.withResolvers();
  const outputRelease = Promise.withResolvers();
  let pulls = 0;
  let signalRoot;
  let unlistened = false;
  const { members, result } = scripted(t, { alpha: 1, beta: 2, gamma: 1 }, {
    processLabel: env => env.find(entry => entry.startsWith("BENCH_JOB="))?.slice("BENCH_JOB=".length),
    async *input() {
      pulls++;
      yield input;
      pulls++;
    },
    async output(fd, bytes) {
      assert.equal(fd, 1);
      assert.deepEqual(bytes, input);
      outputEntered.resolve();
      await outputRelease.promise;
    },
    listenForSignals(send) { signalRoot = send; return () => { unlistened = true; }; },
  });
  const [alpha, beta, gamma] = members.values();
  alpha.blockWrite = frame => {
    if (frame.t === "in") { inputPulled.resolve(); return inputRelease.promise; }
  };
  await alpha.hello();
  await beta.hello();
  assert.equal(alpha.pending, 0);
  await gamma.hello();
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 3 });
  const root = await alpha.next();
  assert.deepEqual(root, { t: "spawn", id: root.id, ...command, supervise: true });
  await inputPulled.promise;
  assert.equal(pulls, 1);
  assert.deepEqual(await alpha.next(), { t: "in", id: root.id, data });
  inputRelease.resolve();
  assert.deepEqual(await alpha.next(), { t: "in-end", id: root.id });
  assert.equal(pulls, 2);

  const first = { ...spawn("first"), env: ["PATH=/bin", "BENCH_JOB=build", "OTHER=private"] };
  await alpha.emit(first);
  assert.deepEqual(await beta.next(), first);
  await alpha.emit(spawn("second"));
  assert.deepEqual(await beta.next(), spawn("second"));
  await alpha.emit(spawn("third"));
  assert.deepEqual(await gamma.next(), spawn("third"));

  for (const frame of [{ t: "in", id: "third", data }, { t: "in-end", id: "third" }, { t: "signal", id: "third", signal: 15 }]) {
    await alpha.emit(frame);
    assert.deepEqual(await gamma.next(), frame);
  }
  signalRoot(2);
  assert.deepEqual(await alpha.next(), { t: "signal", id: root.id, signal: 2 });
  const stderr = { t: "out", id: "third", fd: 2, data };
  await gamma.emit(stderr);
  assert.deepEqual(await alpha.next(), stderr);
  await gamma.exit("third", { signal: 15 });
  assert.deepEqual(await alpha.next(), { t: "stats", id: "third", ...stats });
  assert.deepEqual(await alpha.next(), { t: "exit", id: "third", signal: 15 });
  await alpha.emit(spawn("fourth"));
  assert.deepEqual(await gamma.next(), spawn("fourth"));

  for (const [member, id] of [[beta, "first"], [beta, "second"], [gamma, "fourth"]]) {
    await member.exit(id, { status: 0 });
    assert.deepEqual(await alpha.next(), { t: "stats", id, ...stats });
    assert.deepEqual(await alpha.next(), { t: "exit", id, status: 0 });
  }

  const emit = alpha.raw(Buffer.from([
    { t: "out", id: root.id, fd: 1, data },
    { t: "stats", id: root.id, ...stats },
    { t: "exit", id: root.id, status: 7 },
  ].map(frame => JSON.stringify(frame) + "\n").join("")));
  await outputEntered.promise;
  await Promise.all([alpha.stopped, beta.stopped, gamma.stopped]);
  assert.equal(await Promise.race([result, Promise.resolve("output pending")]), "output pending");
  outputRelease.resolve();
  await emit;
  const done = await result;
  assert.deepEqual(done.exit, { status: 7 });
  assert.deepEqual(done.members.map(member => [member.provider.name, member.onlineCpus, member.processes, member.cpuMs]),
    [["alpha", 1, 1, 6.25], ["beta", 2, 2, 12.5], ["gamma", 1, 2, 12.5]]);
  assert.equal(unlistened, true);
  assert.deepEqual(done.records.filter(record => record.label).map(({ id, label }) => [id, label]), [["first", "build"]]);
  assert.ok(done.records.every(record => record.start <= record.end && record.maxRssKiB === stats.maxRssKiB));
  assert.deepEqual([alpha.endCount, beta.endCount, gamma.endCount], [1, 1, 1]);
});

test("a fast remote writer waits for the stub to return credit after delivery", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  const task = { ...spawn("fast"), uid: 0, gid: 42, groups: [42], umask: 0o027,
    rlimits: [{ resource: 7, soft: 256, hard: null }] };
  await alpha.emit(task);
  assert.deepEqual(await beta.next(), task);
  const output = { t: "out", id: task.id, fd: 1, data: Buffer.alloc(spanDataBytes, 73).toString("base64") };
  let bytes = 0;
  for (let window = 0; window < 3; window++) {
    for (let sent = 0; sent < spanWindowBytes; sent += spanDataBytes) {
      await beta.emit(output);
      assert.deepEqual(await alpha.next(), output);
      bytes += Buffer.from(output.data, "base64").length;
    }
    assert.equal(beta.pending, 0, "accepting a frame at the hub grants no credit to the target");
    const credit = { t: "credit", id: task.id, fd: 1, bytes: spanWindowBytes };
    await alpha.emit(credit);
    assert.deepEqual(await beta.next(), credit);
  }
  assert.equal(bytes, 3 * spanWindowBytes);
  t.diagnostic(`stub delivered ${bytes} bytes through a ${spanWindowBytes}-byte window`);
  for (const frame of [{ t: "in", id: task.id, data: "YQ==" }, { t: "credit", id: task.id, fd: 0, bytes: 1 },
    { t: "closed", id: task.id, fd: 1 }]) {
    const [from, to] = frame.fd === 0 ? [beta, alpha] : [alpha, beta];
    await from.emit(frame);
    assert.deepEqual(await to.next(), frame);
  }
  await beta.exit(task.id, { signal: 13 });
  await beta.emit({ t: "credit", id: task.id, fd: 0, bytes: 1 });
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
});

test("an unread stdin pipe accepts one window and resumes only when fd 0 gets credit", async t => {
  let pulled = 0;
  const { members, result } = scripted(t, { alpha: 1 }, {
    async *input() {
      while (true) { pulled++; yield Buffer.alloc(spanDataBytes); }
    },
  });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  for (let sent = 0; sent < spanWindowBytes; sent += spanDataBytes) {
    const input = await alpha.next();
    assert.equal(input.t, "in");
    assert.equal(Buffer.from(input.data, "base64").length, spanDataBytes);
  }
  await new Promise(setImmediate);
  assert.equal(pulled, spanWindowBytes / spanDataBytes);
  assert.equal(alpha.pending, 0);
  await alpha.emit({ t: "credit", id: root.id, fd: 0, bytes: 1024 });
  assert.equal(Buffer.from((await alpha.next()).data, "base64").length, 1024);
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  t.diagnostic(`unread stdin stopped at ${spanWindowBytes} bytes until a 1024-byte grant`);
});

test("a member cannot send bytes outside its credit window", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  await alpha.next();
  await alpha.next();
  await alpha.emit(spawn("excess"));
  await beta.next();
  const out = { t: "out", id: "excess", fd: 1, data: Buffer.alloc(spanDataBytes).toString("base64") };
  for (let i = 0; i < spanWindowBytes / spanDataBytes; i++) {
    await beta.emit(out);
    await alpha.next();
  }
  await beta.emit({ ...out, data: "YQ==" });
  const failed = await result;
  assert.match(failed.exit.error, /provider beta.*Stream 1 exceeded its span credit/);
  assert.deepEqual(await alpha.next(), { t: "exit", id: "excess", signal: 9 });
  assert.equal(alpha.pending, 0);
});

test("a blocked root output grants no credit and does not stop signals from reaching the origin", async t => {
  const written = Promise.withResolvers();
  let signalRoot;
  const { members, result } = scripted(t, { alpha: 1 }, {
    output: () => written.promise,
    listenForSignals(send) { signalRoot = send; return () => {}; },
  });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: "YQ==" });
  assert.ok(signalRoot(2));
  assert.deepEqual(await alpha.next(), { t: "signal", id: root.id, signal: 2 });
  written.resolve();
  assert.deepEqual(await alpha.next(), { t: "credit", id: root.id, fd: 1, bytes: 1 });
  await alpha.exit(root.id, { signal: 2 });
  assert.deepEqual((await result).exit, { signal: 2 });
});

test("the first interrupt during draining belongs to the CLI", async t => {
  const written = Promise.withResolvers();
  let signalRoot;
  const { members, result } = scripted(t, { alpha: 1 }, {
    output: () => written.promise,
    listenForSignals(send) { signalRoot = send; return () => {}; },
  });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: "YQ==" });
  await alpha.exit(root.id, { status: 0 });
  assert.equal(signalRoot(2), false);
  written.resolve();
  assert.deepEqual((await result).exit, { status: 0 });
});

test("a closed root stdout sends closed to the origin and the guest supplies the exit status", async t => {
  const { members, result } = scripted(t, { alpha: 1 }, { output: () => false });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: "YQ==" });
  assert.deepEqual(await alpha.next(), { t: "closed", id: root.id, fd: 1 });
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: "Yg==" });
  await alpha.exit(root.id, { signal: 13 });
  assert.deepEqual((await result).exit, { signal: 13 });
  assert.equal(alpha.pending, 0);
});

test("a lost span member fails every outstanding process on it and cancels the run", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 2, gamma: 1 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  for (const id of ["first", "second"]) {
    await alpha.emit(spawn(id));
    assert.equal((await beta.next()).id, id);
  }
  beta.finish({ error: "connection reset" });
  const failed = await result;
  assert.match(failed.exit.error, /beta-linux.*provider beta \(BETA\).*connection reset/);
  assert.deepEqual(await alpha.next(), { t: "exit", id: "first", signal: 9 });
  assert.deepEqual(await alpha.next(), { t: "exit", id: "second", signal: 9 });
  assert.deepEqual(failed.records.map(record => record.id), ["first", "second", root.id]);
  assert.ok(failed.records.every(record => record.exit.error === failed.exit.error));
  t.diagnostic("the origin gets a signal exit for each dispatched process; receipts retain connection reset");
  assert.deepEqual(await alpha.stopped, { error: "cancelled by hub" });
  assert.deepEqual(await gamma.stopped, { error: "cancelled by hub" });
});

test("a target's explicit could-not-start exit reaches the origin unchanged", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.emit(spawn("missing"));
  await beta.next();
  const refused = { t: "exit", id: "missing", error: "exec: no such file or directory" };
  await beta.emit(refused);
  assert.deepEqual(await alpha.next(), refused);
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
});

test("an origin background exec arriving after root exit does not dispatch or replace its status", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.raw(Buffer.from([
    { t: "stats", id: root.id, ...stats }, { t: "exit", id: root.id, status: 0 },
    spawn("background"), { t: "in-end", id: "background" },
  ].map(frame => JSON.stringify(frame) + "\n").join("")));
  assert.deepEqual((await result).exit, { status: 0 });
  assert.equal(beta.pending, 0);
  t.diagnostic("the root exits 0 and the late exec reaches no target");
});

test("a member that ends nonzero during drain leaves the root status and records a named warning", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.next();
  await alpha.emit(spawn("background"));
  assert.equal((await beta.next()).id, "background");
  beta.endWith = { error: "provider deadline" };
  await alpha.exit(root.id, { status: 0 });
  const drained = await result;
  assert.deepEqual(drained.exit, { status: 0 });
  const warning = "Span member beta-linux on provider beta (BETA): provider deadline";
  assert.equal(drained.members[1].warning, warning);
  assert.deepEqual(drained.records.find(record => record.id === "background").exit, { error: warning });
  t.diagnostic(warning);
});

test("span fails when a member sends a malformed frame or exits before the root", async t => {
  for (const [breakMember, expected] of [
    [member => member.raw(Buffer.from('{"t":"out","id":"missing","fd":3,"data":"YQ=="}\n')), /Invalid span frame/],
    [async member => {
      const fragment = Buffer.alloc(spanFrameBytes / 4, 65);
      for (let at = 0; at < spanFrameBytes; at += fragment.length) await member.raw(fragment);
    }, /Span frame exceeds 4194304 bytes/],
    [member => member.finish(), /guest job ended before the root process exited/],
  ]) {
    const { members, result } = scripted(t, { alpha: 1, beta: 1 });
    const [alpha, beta] = members.values();
    await Promise.all([alpha.hello(), beta.hello()]);
    await alpha.next();
    await alpha.next();
    await breakMember(beta);
    const failed = await result;
    assert.match(failed.exit.error, /provider beta/);
    assert.match(failed.exit.error, expected);
    assert.deepEqual(await alpha.stopped, { error: "cancelled by hub" });
  }
});

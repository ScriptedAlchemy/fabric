import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { queryObjects } from "node:v8";
import { startSpan } from "@fabric/client/span";
import { runOnSpan } from "@fabric/client/span-run";
import { guestReceiptMismatch } from "@fabric/client/peer-jobs";
import { SpanFrameReader, spanDataBytes, spanControlBytes, spanFrameParts, spanWindowBytes } from "@fabric/contract/span";

const agent = Buffer.of(127, 69, 76, 70, 0, 255);
const command = { path: "/bin/sh", argv: ["/bin/sh", "-ec", "exit 7"], env: ["PATH=/bin"], cwd: "/" };
const wire = (...frames) => Buffer.concat(frames.flatMap(spanFrameParts));
const processId = name => {
  const id = createHash("sha256").update(name).digest("hex");
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join("-");
};
const stats = { userMs: 4.25, systemMs: 2, elapsedMs: 10, maxRssKiB: 64 };

function scripted(t, cpus, options) {
  const pending = new Map();
  const placed = new Map();
  let origin;
  const members = new Map(Object.entries(cpus).map(([name, cpus]) => {
    const boot = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const incoming = [];
    let waiter;
    let io;
    let endCount = 0;
    const provider = { name, id: "SHA256:" + createHash("sha256").update(name).digest("hex") };
    const emit = frame => {
      if (frame.t === "spawn" && !frame.supervise) pending.set(frame.id, frame);
      const target = placed.get(frame.id);
      if (target && frame.t === "out") { origin.receive(frame); return Promise.resolve(); }
      if (target && (frame.t === "credit" || frame.t === "closed" || frame.t === "signal")) {
        target.receive(frame);
        return Promise.resolve();
      }
      if (target && frame.t === "exit") placed.delete(frame.id);
      return io.stdout(wire(frame));
    };
    const receipt = { provider, placement: { onlineCpus: cpus },
      backend: { kind: "wasm", wasmKernel: "a".repeat(64), cost: "emulated", jit: true }, transfers: [],
      ...(typeof options?.receipt === "function" ? options.receipt(name) : options?.receipt) };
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
      receive(frame) {
        if (waiter) {
          const ready = waiter;
          waiter = undefined;
          ready.resolve(frame);
        } else incoming.push(frame);
      },
      blockWrite: undefined,
      seeWrite: undefined,
      endWith: undefined,
      stopped: finished.promise,
      finish(result = { receipt }) { finished.resolve(result); },
      async hello(member = `${name}-linux`) {
        await boot.promise;
        const line = wire({ t: "hello", member, cpus, kernel: "7.3.4", arch: "aarch64" });
        await io.stdout(line.subarray(0, 6));
        await io.stdout(line.subarray(6));
        if (io.span) await emit({ t: "links-ready" });
      },
      emit,
      raw: bytes => io.stdout(bytes),
      admit: () => io.admitted(),
      stageRoot: () => io.stagingRoot?.(),
      prepared: () => io.prepared?.(),
      boot: () => io.booted({ kind: "wasm", wasmKernel: "a".repeat(64), cost: "emulated", jit: true }),
      stderr: bytes => io.stderr(bytes),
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
            const frames = [];
            const reader = new SpanFrameReader();
            reader.push(Buffer.from(bytes), frame => {
              if (frame.data) frame.data = Buffer.from(frame.data);
              frames.push(frame);
            });
            reader.finish();
            this.seeWrite?.(frames);
            for (const frame of frames) {
              if (frame.t === "placed") {
                const target = [...members.values()].find(member => member.provider.id === frame.provider);
                assert.ok(target);
                assert.ok(pending.has(frame.id));
                placed.set(frame.id, target);
                target.receive(pending.get(frame.id));
                pending.delete(frame.id);
              } else if (frame.t === "route-signal") {
                const target = [...members.values()].find(member => member.provider.id === frame.provider);
                assert.ok(target);
                target.receive({ t: "signal", id: frame.id, signal: frame.signal });
              } else this.receive(frame);
              await this.blockWrite?.(frame);
            }
          },
          end: async () => { endCount++; finished.resolve(this.endWith ?? { receipt }); },
        });
        return finished.promise.finally(() => io.signal.removeEventListener("abort", abort));
      },
    }];
  }));
  origin = members.values().next().value;
  const providers = [...members.values()].map(member => member.provider);
  const { input, output, listenForSignals, session, receipt: _, ...rest } = options ?? {};
  const span = startSpan({
    providers, origin: providers[0].id, agent: () => agent,
    submit: (provider, io) => members.get(provider.name).start(io),
    signal: t.signal, startupMs: 60_000, ...rest,
  });
  // The single-command shape fabric span uses: run one command, and close as soon as it exits.
  const result = session ? undefined : Promise.all([span.run(command, { input, output, listenForSignals }), span.close()])
    .then(([{ exit }, report]) => ({ exit, ...report }));
  return { members, result, span };
}

function spawn(id, root) {
  return { t: "spawn", id, root, path: "/bin/cat", argv: ["/bin/cat"], env: ["PATH=/bin"], cwd: "/", stdin: "eof-pipe" };
}

test("span waits for hello, places by free vCPUs and records placed terminals and handles root I/O by process ID", async t => {
  const data = Buffer.of(97, 0, 98, 255);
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
      yield data;
      pulls++;
    },
    async output(fd, bytes) {
      assert.equal(fd, 1);
      assert.deepEqual(bytes, data);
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
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 3, running: 0, routed: 0, members: ["beta-linux", "gamma-linux"] });
  const root = await alpha.next();
  assert.deepEqual(root, { t: "spawn", id: root.id, ...command, stdin: "stream", supervise: true });
  await inputPulled.promise;
  assert.deepEqual(await alpha.next(), { t: "in", id: root.id, data });
  assert.deepEqual(await alpha.next(), { t: "in-end", id: root.id });
  assert.equal(pulls, 2);
  inputRelease.resolve();

  const first = { ...spawn(processId("first"), root.id), env: ["PATH=/bin", "BENCH_JOB=build", "OTHER=private"] };
  await alpha.emit(first);
  assert.deepEqual(await beta.next(), first);
  await alpha.emit(spawn(processId("second"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("second"), root.id));
  await alpha.emit(spawn(processId("third"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("third"), root.id));

  const signal = { t: "signal", id: processId("third"), signal: 15 };
  await alpha.emit(signal);
  assert.deepEqual(await gamma.next(), signal);
  signalRoot(2);
  assert.deepEqual(await alpha.next(), { t: "signal", id: root.id, signal: 2 });
  const stderr = { t: "out", id: processId("third"), fd: 2, data };
  await gamma.emit(stderr);
  assert.deepEqual(await alpha.next(), stderr);
  await gamma.exit(processId("third"), { signal: 15 });
  assert.deepEqual(await alpha.next(), { t: "stats", id: processId("third"), ...stats });
  assert.deepEqual(await alpha.next(), { t: "exit", id: processId("third"), signal: 15 });
  await alpha.emit(spawn(processId("fourth"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("fourth"), root.id));

  for (const [member, id] of [[beta, processId("first")], [beta, processId("second")], [gamma, processId("fourth")]]) {
    await member.exit(id, { status: 0 });
    assert.deepEqual(await alpha.next(), { t: "stats", id, ...stats });
    assert.deepEqual(await alpha.next(), { t: "exit", id, status: 0 });
  }

  const emit = alpha.raw(wire(
    { t: "out", id: root.id, fd: 1, data },
    { t: "stats", id: root.id, ...stats },
    { t: "exit", id: root.id, status: 7 },
  ));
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
  assert.deepEqual(done.records.filter(record => record.label).map(({ id, label }) => [id, label]), [[processId("first"), "build"]]);
  assert.ok(done.records.every(record => record.start <= record.end && record.maxRssKiB === stats.maxRssKiB));
  assert.deepEqual([alpha.endCount, beta.endCount, gamma.endCount], [1, 1, 1]);
});

test("one span runs commands in turn on the same members and reports each command's processes", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const [alpha, beta] = members.values();
  const outputs = [];
  const first = span.run(command, { output: (fd, bytes) => { outputs.push(["first", fd, bytes.toString()]); } });
  const second = span.run({ ...command, argv: ["/bin/sh", "-ec", "exit 3"] },
    { output: (fd, bytes) => { outputs.push(["second", fd, bytes.toString()]); } });
  await Promise.all([alpha.hello(), beta.hello()]);
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 1, running: 0, routed: 0, members: ["beta-linux"] });
  const root = await alpha.next();
  assert.deepEqual(root, { t: "spawn", id: root.id, ...command, stdin: "null-device", supervise: true });
  await alpha.emit(spawn(processId("child"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("child"), root.id));
  await beta.emit({ t: "out", id: processId("child"), fd: 1, data: Buffer.from("a") });
  assert.deepEqual(await alpha.next(), { t: "out", id: processId("child"), fd: 1, data: Buffer.from("a") });
  await beta.exit(processId("child"), { status: 0 });
  await alpha.next();
  await alpha.next();
  assert.equal(alpha.pending, 0, "the second command waits for the first");
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("one") });
  await alpha.exit(root.id, { status: 7 });
  const one = await first;
  assert.deepEqual(one.exit, { status: 7 });
  assert.deepEqual(one.records.map(record => [record.id, record.provider.name]), [[processId("child"), "beta"], [root.id, "alpha"]]);
  assert.deepEqual(await alpha.next(), { t: "credit", id: root.id, fd: 1, bytes: 3 });

  const next = await alpha.next();
  assert.equal(next.t, "spawn");
  assert.notEqual(next.id, root.id);
  assert.equal(next.supervise, true);
  assert.equal(next.stdin, "null-device");
  const closed = span.close();
  await assert.rejects(span.run(command), /The span is closed/);
  await alpha.emit({ t: "out", id: next.id, fd: 2, data: Buffer.from("two") });
  await alpha.exit(next.id, { status: 3 });
  const two = await second;
  assert.deepEqual(two.exit, { status: 3 });
  assert.deepEqual(two.records.map(record => record.id), [next.id]);
  const report = await closed;
  assert.equal(report.error, undefined);
  assert.deepEqual(report.records.map(record => record.id), [processId("child"), root.id, next.id]);
  assert.deepEqual(outputs, [["first", 1, "one"], ["second", 2, "two"]]);
  assert.deepEqual([alpha.endCount, beta.endCount], [1, 1], "each member's input ends once, at close");
});

test("a span snapshots command arrays before readiness and queue waits", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const submitted = { ...command, argv: [...command.argv], env: [...command.env] };
  const first = span.run(submitted);
  submitted.argv[2] = "exit 3";
  submitted.env.push("LABEL=queued");
  await alpha.hello();
  await alpha.next(); // capacity
  const root = await alpha.next();

  const second = span.run(submitted);
  submitted.argv[2] = "exit 9";
  submitted.argv.push("later");
  submitted.env[0] = "PATH=/sbin";
  submitted.env.push("ADDED=later");
  await alpha.exit(root.id, { status: 7 });
  const one = await first;
  const next = await alpha.next();
  await alpha.exit(next.id, { status: 3 });
  const two = await second;
  const closed = await span.close();

  assert.deepEqual(root, { t: "spawn", id: root.id, ...command, stdin: "null-device", supervise: true });
  assert.deepEqual(next, { t: "spawn", id: next.id, ...command, argv: ["/bin/sh", "-ec", "exit 3"],
    env: ["PATH=/bin", "LABEL=queued"], stdin: "null-device", supervise: true });
  assert.deepEqual(submitted.argv, ["/bin/sh", "-ec", "exit 9", "later"]);
  assert.deepEqual(submitted.env, ["PATH=/sbin", "LABEL=queued", "ADDED=later"]);
  assert.deepEqual([one.exit, two.exit], [{ status: 7 }, { status: 3 }]);
  assert.equal(closed.error, undefined);
  assert.equal(alpha.endCount, 1);
});

test("a span snapshots the serialized array values rather than a caller's custom iteration", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const argv = [...command.argv];
  const env = [...command.env];
  argv[Symbol.iterator] = function* () { yield "/bin/false"; };
  env[Symbol.iterator] = function* () { yield "PATH=/unexpected"; };
  const run = span.run({ ...command, argv, env });
  argv[0] = "/bin/false";
  env[0] = "PATH=/later";
  await alpha.hello();
  await alpha.next(); // capacity
  const spawn = await alpha.next();
  await alpha.exit(spawn.id, { status: 7 });
  await run;
  await span.close();
  assert.deepEqual(spawn.argv, command.argv);
  assert.deepEqual(spawn.env, command.env);
});

test("a throwing Span signal registration releases its queue position and pending root", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const reason = new Error("signal registration failed");
  await assert.rejects(span.run(command, { listenForSignals() { throw reason; } }), error => error === reason);
  const next = span.run(command);
  await alpha.hello();
  assert.equal((await alpha.next()).t, "capacity");
  await settledTurn();
  assert.equal(alpha.pending, 1, "the next command reached the member");
  const root = await alpha.next();
  await alpha.exit(root.id, { status: 7 });
  assert.deepEqual((await next).exit, { status: 7 });
  const closed = span.close();
  await settledTurn();
  assert.equal(alpha.endCount, 1, "the failed registration did not leave a pending root");
  assert.equal((await closed).error, undefined);
});

test("a throwing Span signal cleanup still returns stdin and releases the next command", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const reason = new Error("signal cleanup failed");
  const source = stalledSource();
  const failed = assert.rejects(span.run(command, {
    input: () => source,
    listenForSignals: () => () => { throw reason; },
  }), error => error === reason);
  const next = span.run(command);
  const root = await alpha.next();
  await settledTurn();
  assert.equal(alpha.pending, 0);
  await alpha.exit(root.id, { status: 7 });
  await failed;
  await settledTurn();
  assert.equal(source.returned, true);
  assert.equal(alpha.pending, 1, "the queued command reached the member");
  const subsequent = await alpha.next();
  await alpha.exit(subsequent.id, { status: 0 });
  assert.deepEqual((await next).exit, { status: 0 });
  assert.equal((await span.close()).error, undefined);
  assert.equal(alpha.endCount, 1);
});

test("aborting a command kills its root and every process placed while it ran, and leaves an earlier command's process alone", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 2 }, { session: true });
  const [alpha, beta] = members.values();
  const outputs = [];
  const first = span.run(command, { output: (fd, bytes) => { outputs.push(["first", bytes.toString()]); } });
  await Promise.all([alpha.hello(), beta.hello()]);
  const ready = await span.ready();
  assert.deepEqual(ready.map(({ provider, member, cpus }) => [provider.name, member, cpus]), [["alpha", "alpha-linux", 1], ["beta", "beta-linux", 2]]);
  await alpha.next();
  const root = await alpha.next();
  // The first command leaves a background process on beta and exits.
  await alpha.emit(spawn(processId("left"), root.id));
  assert.equal((await beta.next()).id, processId("left"));
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await first).records.map(record => record.id), [root.id]);

  const abort = new AbortController();
  const second = span.run(command, { signal: abort.signal, output: (fd, bytes) => { outputs.push(["second", bytes.toString()]); } });
  const next = await alpha.next();
  assert.equal(next.supervise, true);
  // A different command is active when a surviving descendant of the first
  // asks for a placement. Its record belongs to the span, not the new run.
  await alpha.emit(spawn(processId("late-from-first"), root.id));
  assert.equal((await beta.next()).id, processId("late-from-first"));
  await alpha.emit(spawn(processId("placed"), next.id));
  assert.equal((await beta.next()).id, processId("placed"));
  // The earlier command's process still runs. Its output goes to its stub, never to the running command.
  await beta.emit({ t: "out", id: processId("left"), fd: 1, data: Buffer.from("left") });
  assert.deepEqual(await alpha.next(), { t: "out", id: processId("left"), fd: 1, data: Buffer.from("left") });
  abort.abort(new Error("stop"));
  assert.deepEqual(await alpha.next(), { t: "signal", id: next.id, signal: 9 });
  assert.deepEqual(await beta.next(), { t: "signal", id: next.id, signal: 9 });
  assert.deepEqual(await beta.next(), { t: "signal", id: processId("placed"), signal: 9 });
  assert.equal(beta.pending, 0, "the earlier command's process is not signalled");
  await beta.exit(processId("placed"), { signal: 9 });
  await alpha.next();
  await alpha.next();
  await alpha.exit(next.id, { signal: 9 });
  await assert.rejects(second, /stop/);
  assert.deepEqual(outputs, []);
  const third = span.run(command);
  const current = await alpha.next();
  await alpha.emit(spawn(processId("late-from-killed-second"), next.id));
  assert.deepEqual(await alpha.next(), { t: "exit", id: processId("late-from-killed-second"), signal: 9, lost: true });
  assert.equal(beta.pending, 0);
  await alpha.exit(current.id, { status: 0 });
  await third;
  await beta.exit(processId("left"), { status: 0 });
  await beta.exit(processId("late-from-first"), { status: 0 });
  const report = await span.close();
  assert.deepEqual(report.records.map(record => record.id), [root.id, processId("placed"), next.id, current.id, processId("left"), processId("late-from-first")]);
});

test("abort waits for a placement made after the root exited with output still pending", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const [alpha, beta] = members.values();
  const abort = new AbortController(), callback = Promise.withResolvers();
  const run = span.run(command, { signal: abort.signal, output: () => callback.promise });
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("a") });
  await alpha.exit(root.id, { status: 0 });
  await alpha.emit(spawn(processId("late-child"), root.id));
  await beta.next();
  const reason = new Error("abort while output is held");
  let rejected = false;
  const rejection = assert.rejects(run, error => {
    rejected = true;
    return error === reason;
  });
  abort.abort(reason);
  assert.deepEqual(await alpha.next(), { t: "signal", id: root.id, signal: 9 });
  assert.deepEqual(await beta.next(), { t: "signal", id: root.id, signal: 9 });
  assert.deepEqual(await beta.next(), { t: "signal", id: processId("late-child"), signal: 9 });
  assert.equal(rejected, false);
  await beta.exit(processId("late-child"), { signal: 9 });
  await rejection;
  callback.resolve();
  await span.close();
});

test("a command passed to run while another runs starts when the first ends", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const first = span.run(command);
  const second = span.run({ ...command, argv: ["/bin/true"] });
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  await new Promise(setImmediate);
  assert.equal(alpha.pending, 0, "no second spawn while the first command runs");
  await alpha.exit(root.id, { status: 0 });
  await first;
  const next = await alpha.next();
  assert.deepEqual(next, { t: "spawn", id: next.id, ...command, argv: ["/bin/true"], stdin: "null-device", supervise: true });
  await alpha.exit(next.id, { status: 0 });
  assert.deepEqual((await second).exit, { status: 0 });
  await span.close();
});

test("a command's collected output stops at the cap and says so, and a slow callback holds the writer", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const chunk = Buffer.alloc(spanDataBytes, 120);
  const frames = spanWindowBytes / spanDataBytes + 2;
  const collected = runOnSpan(span, "/bin/sh", ["-c", "big"]);
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  assert.deepEqual(root.argv, ["/bin/sh", "-c", "big"]);
  assert.equal(root.stdin, "null-device");
  for (let sent = 0; sent < frames; sent++) {
    await alpha.emit({ t: "out", id: root.id, fd: 1, data: chunk });
    assert.deepEqual(await alpha.next(), { t: "credit", id: root.id, fd: 1, bytes: spanDataBytes });
  }
  await alpha.exit(root.id, { status: 0 });
  const result = await collected;
  assert.equal(result.stdout.length, 1_048_576);
  assert.deepEqual(result.truncated, { stdout: true, stderr: false });
  assert.equal(result.exitCode, 0);

  const release = Promise.withResolvers();
  let received = 0;
  const streamed = runOnSpan(span, "/bin/sh", ["-c", "slow"], { stdin: "in", async onStderr(bytes) { received += bytes.length; await release.promise; } });
  const next = await alpha.next();
  assert.deepEqual(await alpha.next(), { t: "in", id: next.id, data: Buffer.from("in") });
  assert.deepEqual(await alpha.next(), { t: "in-end", id: next.id });
  for (let sent = 0; sent < spanWindowBytes / spanDataBytes; sent++) await alpha.emit({ t: "out", id: next.id, fd: 2, data: chunk });
  await new Promise(setImmediate);
  assert.equal(alpha.pending, 0, "no credit while the callback is pending");
  assert.equal(received, spanDataBytes);
  release.resolve();
  for (let granted = 0; granted < spanWindowBytes; granted += spanDataBytes) {
    assert.deepEqual(await alpha.next(), { t: "credit", id: next.id, fd: 2, bytes: spanDataBytes });
  }
  await alpha.emit({ t: "out", id: next.id, fd: 2, data: chunk });
  assert.deepEqual(await alpha.next(), { t: "credit", id: next.id, fd: 2, bytes: spanDataBytes });
  await alpha.exit(next.id, { status: 5 });
  const slow = await streamed;
  assert.equal(received, spanWindowBytes + spanDataBytes);
  assert.deepEqual([slow.exitCode, slow.stdout, slow.stderr, slow.truncated], [5, "", "", { stdout: false, stderr: false }]);
  await span.close();
});

test("a span that fails to start with blank stderr keeps the original member error", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const run = span.run(command);
  const beta = members.get("beta");
  await beta.stderr(Buffer.alloc(0));
  await beta.stderr(Buffer.from(" \n"));
  beta.finish({ error: "no fit" });
  const { exit, records } = await run;
  const error = `Span member beta on provider beta (${beta.provider.id}): no fit`;
  assert.deepEqual(exit, { error });
  assert.deepEqual(records, []);
  assert.equal((await span.close()).error, error);
});

test("span startup failure reports only the failed member's fragmented stderr", async t => {
  for (const withDiagnostic of [false, true]) {
    const seen = [];
    const { members, span } = scripted(t, { alpha: 1, beta: 1 }, {
      session: true,
      ...(withDiagnostic && { diagnostic: (provider, bytes) => { seen.push([provider.name, Buffer.from(bytes)]); } }),
    });
    const [alpha, beta] = members.values();
    beta.admit();
    const unrelated = Buffer.from("alpha is ready\n");
    await alpha.stderr(unrelated);
    await alpha.hello();
    const details = Buffer.from("fabric-span: could not open café\n");
    const fragments = [details.subarray(0, -2), details.subarray(-2)];
    for (const fragment of fragments) await beta.stderr(fragment);
    const ready = span.ready();
    const run = span.run(command);
    beta.finish({ error: "exit 2" });
    const error = `Span member beta on provider beta (${beta.provider.id}): exit 2\n${details.toString().trim()}`;
    assert.deepEqual(await ready, { error });
    assert.deepEqual(await run, { exit: { error }, records: [] });
    assert.equal((await span.close()).error, error);
    assert.equal(alpha.pending, 0);
    assert.deepEqual(seen, withDiagnostic ? [["alpha", unrelated], ...fragments.map(bytes => ["beta", bytes])] : []);
  }
});

test("a startup timeout names each pending member's stage, the elapsed time and how to raise the deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { members, span } = scripted(t, { alpha: 1, beta: 1, gamma: 1, delta: 1, epsilon: 1, zeta: 1 },
    { session: true, startupMs: 90_000, startupHint: "Pass --deadline DURATION to allow longer." });
  const [alpha, beta, gamma, delta, epsilon, zeta] = members.values();
  await alpha.hello();
  beta.admit();
  gamma.stageRoot();
  zeta.stageRoot();
  zeta.prepared();
  delta.admit();
  delta.boot();
  epsilon.admit();
  epsilon.boot();
  await epsilon.raw(wire({ t: "hello", member: "epsilon-linux", cpus: 1, kernel: "7.3.4", arch: "aarch64" }));
  const ready = span.ready();
  t.mock.timers.tick(90_000);
  const { error } = await ready;
  const member = (name, linux = name) => `member ${linux} on provider ${name} \\(${members.get(name).provider.id}\\)`;
  assert.match(error, /^Span timed out after \d+\.\d s of its 90\.0 s startup deadline\. 5 of 6 members are not ready\. /);
  assert.match(error, new RegExp(`${member("beta")}: admitted, booting \\(admitted at \\d+\\.\\d s\\)\\.`));
  assert.match(error, new RegExp(`${member("gamma")}: staging its root \\(root staging began at \\d+\\.\\d s\\)\\.`));
  assert.match(error, new RegExp(`${member("delta")}: booted, waiting for hello \\(admitted at \\d+\\.\\d s, booted at \\d+\\.\\d s\\)\\.`));
  assert.match(error, new RegExp(`${member("epsilon", "epsilon-linux")}: waiting for provider links after hello`));
  assert.match(error, new RegExp(`${member("zeta")}: waiting for admission`));
  assert.doesNotMatch(error, /member alpha-linux/);
  assert.match(error, /Pass --deadline DURATION to allow longer\.$/);
  await span.close().catch(() => {});
});

test("span startup failure retains a bounded stderr tail and reports clipping", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.stderr(Buffer.from(`discarded beginning\n${"x".repeat(8192)}`));
  await alpha.stderr(Buffer.from("\nfabric-span: link setup failed\n"));
  alpha.finish({ error: "exit 2" });
  const { error } = await span.ready();
  assert.match(error, /startup stderr truncated/);
  assert.match(error, /fabric-span: link setup failed$/);
  assert.doesNotMatch(error, /discarded beginning/);
  assert.ok(Buffer.byteLength(error) < 8192);
  assert.equal((await span.close()).error, error);
});

test("root input sends several ordered frames before the first transport acknowledgement", async t => {
  const chunk = Buffer.alloc(spanDataBytes);
  const { members, result } = scripted(t, { alpha: 1 }, {
    async *input() {
      for (let sequence = 1; sequence <= 4; sequence++) {
        chunk.fill(sequence);
        yield chunk;
      }
    },
  });
  const alpha = members.get("alpha");
  const acknowledge = Promise.withResolvers();
  alpha.blockWrite = frame => frame.t === "in" ? acknowledge.promise : undefined;
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  for (let sequence = 1; sequence <= 4; sequence++) {
    assert.deepEqual(await alpha.next(), { t: "in", id: root.id, data: Buffer.alloc(spanDataBytes, sequence) });
  }
  assert.deepEqual(await alpha.next(), { t: "in-end", id: root.id });
  acknowledge.resolve();
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
});

test("aborting root stdin delivers the kill with earlier transport acknowledgements pending", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const abort = new AbortController();
  const acknowledge = Promise.withResolvers();
  const returned = Promise.withResolvers();
  const reason = new Error("stop input");
  alpha.blockWrite = frame => frame.t === "in" ? acknowledge.promise : undefined;
  const ran = span.run(command, {
    signal: abort.signal,
    input: () => ({
      [Symbol.asyncIterator]() {
        let sent = false;
        return {
          async next() {
            if (sent) return new Promise(() => {});
            sent = true;
            return { value: Buffer.alloc(3 * spanDataBytes), done: false };
          },
          async return() { returned.resolve(); return { done: true }; },
        };
      },
    }),
  });
  const rejected = assert.rejects(ran, error => error === reason);
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  for (let frame = 0; frame < 3; frame++) assert.equal((await alpha.next()).t, "in");
  abort.abort(reason);
  await returned.promise;
  assert.deepEqual(await alpha.next(), { t: "signal", id: root.id, signal: 9 });
  await alpha.exit(root.id, { signal: 9 });
  await rejected;
  acknowledge.resolve();
  assert.equal((await span.close()).error, undefined);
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
    assert.equal(input.data.length, spanDataBytes);
  }
  await new Promise(setImmediate);
  assert.equal(pulled, spanWindowBytes / spanDataBytes);
  assert.equal(alpha.pending, 0);
  await alpha.emit({ t: "credit", id: root.id, fd: 0, bytes: 1024 });
  assert.equal((await alpha.next()).data.length, 1024);
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  t.diagnostic(`unread stdin stopped at ${spanWindowBytes} bytes until a 1024-byte grant`);
});

test("the Span caller rejects placed output before it can reach a root callback", async t => {
  const observed = [];
  const { members, result } = scripted(t, { alpha: 1, beta: 1 }, { output: (_, bytes) => observed.push(bytes) });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  const id = processId("bypass");
  await alpha.emit(spawn(id, root.id));
  await beta.next();
  await beta.raw(wire({ t: "out", id, fd: 1, data: Buffer.from("placed bytes") }));
  await tellsOrigin(alpha, [id], beta, { remote: 0, running: 0, routed: 1, members: [] });
  await alpha.exit(root.id, { status: 0 });
  const report = await result;
  assert.deepEqual(report.exit, { status: 0 });
  assert.match(report.members[1].warning, /provider beta.*placed output reached the Span caller/);
  assert.deepEqual(observed, []);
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
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("a") });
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
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("a") });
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
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("a") });
  assert.deepEqual(await alpha.next(), { t: "closed", id: root.id, fd: 1 });
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("b") });
  await alpha.exit(root.id, { signal: 13 });
  assert.deepEqual((await result).exit, { signal: 13 });
  assert.equal(alpha.pending, 0);
});

// What the origin hears of a lost member: an exit for each process it ran, then the loss, then what is left.
async function tellsOrigin(alpha, ids, member, capacity) {
  for (const id of ids) assert.deepEqual(await alpha.next(), { t: "exit", id, signal: 9, lost: true });
  assert.deepEqual(await alpha.next(), { t: "member-lost", provider: member.provider.id });
  assert.deepEqual(await alpha.next(), { t: "capacity", ...capacity });
}

test("a lost member ends only its own processes, and the span places nothing more there", async t => {
  const outputs = [];
  const diagnostics = [];
  const { members, result } = scripted(t, { alpha: 1, beta: 4, gamma: 1 }, {
    output: (fd, bytes) => { outputs.push([fd, bytes.toString()]); },
    diagnostic: (provider, bytes) => { diagnostics.push(`${provider.name}: ${bytes}`); },
  });
  const [alpha, beta, gamma] = members.values();
  beta.admit();
  await beta.stderr(Buffer.from("beta startup diagnostic\n"));
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next();
  const root = await alpha.next();
  const data = Buffer.from("command stderr\n");
  await alpha.emit({ t: "out", id: root.id, fd: 2, data });
  assert.deepEqual(await alpha.next(), { t: "credit", id: root.id, fd: 2, bytes: data.length });
  for (const id of [processId("first"), processId("second")]) {
    await alpha.emit(spawn(id, root.id));
    assert.equal((await beta.next()).id, id);
  }
  await alpha.emit({ ...spawn(processId("third"), root.id), target: "gamma-linux" });
  assert.equal((await gamma.next()).id, processId("third"));
  await beta.stderr(Buffer.from("beta runtime diagnostic\n"));
  beta.finish({ error: "connection reset\nVM console tail:", outcome: "lost" });
  await tellsOrigin(alpha, [processId("first"), processId("second")], beta, { remote: 1, running: 1, routed: 3, members: ["gamma-linux"] });

  // Beta offered the most vCPUs. The next process and a pin to beta show that it takes nothing more.
  await alpha.emit(spawn(processId("fourth"), root.id));
  assert.equal((await gamma.next()).id, processId("fourth"));
  await alpha.emit({ ...spawn(processId("pinned"), root.id), target: "beta-linux" });
  assert.deepEqual(await alpha.next(), { t: "exit", id: processId("pinned"), signal: 9, lost: true });
  for (const name of ["third", "fourth"]) {
    await gamma.exit(processId(name), { status: 0 });
    assert.equal((await alpha.next()).t, "stats");
    assert.deepEqual(await alpha.next(), { t: "exit", id: processId(name), status: 0 });
  }
  await alpha.exit(root.id, { status: 0 });
  const report = await result;
  assert.deepEqual(report.exit, { status: 0 });
  assert.equal(report.error, undefined);
  assert.deepEqual(outputs, [[2, data.toString()]]);
  const error = `Span member beta-linux on provider beta (${beta.provider.id}): connection reset\nVM console tail:`;
  assert.deepEqual(report.records.map(record => [record.id, record.exit]), [[processId("first"), { error }], [processId("second"), { error }],
    [processId("third"), { status: 0 }], [processId("fourth"), { status: 0 }], [root.id, { status: 0 }]]);
  assert.deepEqual(report.members.map(member => member.warning), [undefined, error, undefined]);
  assert.deepEqual([alpha.endCount, beta.endCount, gamma.endCount], [1, 0, 1]);
  assert.match(diagnostics.at(-1), /^beta: fabric-span: this member was lost\. Processes ended with it: 2\. connection reset\n$/);
});

test("a span outlives an idle member, two members lost at once and a placement that crossed the loss of the last one", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1, gamma: 1, delta: 1 }, { session: true });
  const [alpha, beta, gamma, delta] = members.values();
  await Promise.all([...members.values()].map(member => member.hello()));
  await alpha.next();
  beta.finish({ error: "guest killed" });
  await tellsOrigin(alpha, [], beta, { remote: 2, running: 0, routed: 0, members: ["gamma-linux", "delta-linux"] });

  const run = span.run(command);
  const root = await alpha.next();
  for (const [name, member] of [["one", gamma], ["two", delta]]) {
    await alpha.emit(spawn(processId(name), root.id));
    assert.equal((await member.next()).id, processId(name));
  }
  gamma.finish({ error: "host gone", outcome: "lost" });
  delta.finish({ error: "host gone", outcome: "lost" });
  await tellsOrigin(alpha, [processId("one")], gamma, { remote: 1, running: 1, routed: 2, members: ["delta-linux"] });
  await tellsOrigin(alpha, [processId("two")], delta, { remote: 0, running: 0, routed: 2, members: [] });
  await alpha.emit(spawn(processId("crossed"), root.id));
  assert.deepEqual(await alpha.next(), { t: "exit", id: processId("crossed"), signal: 9, lost: true });
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await run).exit, { status: 0 });

  const next = runOnSpan(span, "/bin/true");
  await alpha.exit((await alpha.next()).id, { status: 0 });
  assert.equal((await next).exitCode, 0);
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.deepEqual(report.members.map(member => member.warning?.split("): ")[1]), [undefined, "guest killed", "host gone", "host gone"]);
});

test("the origin's word that a link failed retires that member alone and ends its guest", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 2, gamma: 1 }, { session: true });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([...members.values()].map(member => member.hello()));
  await alpha.next();
  const run = span.run(command);
  const root = await alpha.next();
  await alpha.emit(spawn(processId("linked"), root.id));
  await beta.next();
  await alpha.emit({ t: "member-lost", provider: beta.provider.id, error: "link timed out" });
  assert.deepEqual(await beta.stopped, { error: "cancelled by hub" });
  await tellsOrigin(alpha, [processId("linked")], beta, { remote: 1, running: 0, routed: 1, members: ["gamma-linux"] });
  // Its last frames may still be on the way.
  await beta.exit(processId("linked"), { status: 0 });
  await alpha.exit(root.id, { status: 0 });
  assert.match((await run).records[0].exit.error, /beta-linux.*link timed out/);
  assert.equal((await span.close()).error, undefined);
  assert.equal(gamma.endCount, 1);
});

test("losing the origin ends the span and every process in it", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("placed"), root.id));
  await beta.next();
  alpha.finish({ error: "connection reset", outcome: "lost" });
  const failed = await result;
  assert.deepEqual(failed.exit, { error: `Span member alpha-linux on provider alpha (${alpha.provider.id}): connection reset` });
  assert.deepEqual(failed.records.map(record => record.exit), [failed.exit, failed.exit]);
  assert.deepEqual(await beta.stopped, { error: "cancelled by hub" });
});

test("a target's explicit could-not-start exit reaches the origin unchanged", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("missing"), root.id));
  await beta.next();
  const refused = { t: "exit", id: processId("missing"), error: "exec: no such file or directory", neverStarted: true };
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
  await alpha.raw(wire(
    { t: "stats", id: root.id, ...stats }, { t: "exit", id: root.id, status: 0 },
    spawn(processId("background"), root.id),
  ));
  assert.deepEqual((await result).exit, { status: 0 });
  assert.equal(beta.pending, 0);
  t.diagnostic("the root exits 0 and the late exec reaches no target");
});

test("a span report keeps each member's validated network, root and filesystem receipt metadata", async t => {
  const image = { sha256: "c".repeat(64), cache: "miss", buildMs: 17 };
  const { members, result } = scripted(t, { alpha: 1, beta: 1 }, {
    receipt: name => name === "alpha"
      ? { root: image, network: "direct", filesystem: { readBytes: 4096, writeBytes: 1024 } }
      : { network: "direct", filesystem: { readBytes: 0, writeBytes: 0 } },
  });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.exit(root.id, { status: 0 });
  const report = await result;
  assert.deepEqual(report.members.map(member => member.root), [image, undefined]);
  assert.deepEqual(report.members.map(({ provider, network, filesystem }) => ({ provider: provider.name, network, filesystem })), [
    { provider: "alpha", network: "direct", filesystem: { readBytes: 4096, writeBytes: 1024 } },
    { provider: "beta", network: "direct", filesystem: { readBytes: 0, writeBytes: 0 } },
  ]);
});

test("a member lost while the span closes leaves the root status and a warning, and a lost origin fails the span, whatever the text", async t => {
  for (const [endWith, text] of [
    [{ error: `lost · ${guestReceiptMismatch}`, outcome: "lost" }, /Guest receipt does not match the submission/],
    [{ error: "lost · provider went quiet", outcome: "lost" }, /provider went quiet/],
    [{ error: "unknown · provider went quiet", outcome: "unknown" }, /provider went quiet/],
  ]) {
    const { members, result } = scripted(t, { alpha: 1, beta: 1 });
    const [alpha, beta] = members.values();
    await Promise.all([alpha.hello(), beta.hello()]);
    await alpha.next();
    const root = await alpha.next();
    await alpha.emit(spawn(processId("background"), root.id));
    assert.equal((await beta.next()).id, processId("background"));
    beta.endWith = endWith;
    await alpha.exit(root.id, { status: 0 });
    const report = await result;
    assert.deepEqual(report.exit, { status: 0 });
    assert.equal(report.error, undefined);
    const { warning } = report.members[1];
    assert.match(warning, /Span member beta-linux on provider beta /);
    assert.match(warning, text);
    assert.deepEqual(report.records.find(record => record.id === processId("background")).exit, { error: warning });
    assert.equal(beta.endCount, 1);

    const origin = scripted(t, { alpha: 1, beta: 1 });
    await Promise.all([...origin.members.values()].map(member => member.hello()));
    const first = origin.members.get("alpha");
    await first.next();
    first.endWith = endWith;
    await first.exit((await first.next()).id, { status: 0 });
    const failed = await origin.result;
    assert.match(failed.error, /Span member alpha-linux on provider alpha /);
    assert.match(failed.error, text);
  }
});

test("the receipt mismatch wording alone does not make a member error uncertain", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("background"), root.id));
  assert.equal((await beta.next()).id, processId("background"));
  beta.endWith = { error: `exit 3 · ${guestReceiptMismatch}` };
  await alpha.exit(root.id, { status: 0 });
  const drained = await result;
  assert.deepEqual(drained.exit, { status: 0 });
  assert.match(drained.members[1].warning, /Guest receipt does not match the submission/);
});

test("a member that ends nonzero during drain leaves the root status and records a named warning", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("background"), root.id));
  assert.equal((await beta.next()).id, processId("background"));
  beta.endWith = { error: "provider deadline" };
  await alpha.exit(root.id, { status: 0 });
  const drained = await result;
  assert.deepEqual(drained.exit, { status: 0 });
  const warning = "Span member beta-linux on provider beta (" + beta.provider.id + "): provider deadline";
  assert.equal(drained.members[1].warning, warning);
  assert.deepEqual(drained.records.find(record => record.id === processId("background")).exit, { error: warning });
  t.diagnostic(warning);
});

test("a member that sends a malformed frame or exits before the root is lost alone", async t => {
  for (const [breakMember, expected] of [
    [member => member.raw(Buffer.of(0, 3, 1, 0, 0, 0)), /Invalid span data frame header/],
    [async member => {
      const fragment = Buffer.alloc(spanControlBytes / 4, 65);
      for (let at = 0; at < spanControlBytes; at += fragment.length) await member.raw(fragment);
    }, /Span control frame exceeds 4194304 bytes/],
    [member => member.finish(), /guest job ended before the span closed/],
  ]) {
    const { members, result } = scripted(t, { alpha: 1, beta: 1 });
    const [alpha, beta] = members.values();
    await Promise.all([alpha.hello(), beta.hello()]);
    await alpha.next();
    const root = await alpha.next();
    await breakMember(beta);
    await tellsOrigin(alpha, [], beta, { remote: 0, running: 0, routed: 0, members: [] });
    await alpha.exit(root.id, { status: 0 });
    const report = await result;
    assert.deepEqual(report.exit, { status: 0 });
    assert.match(report.members[1].warning, /provider beta/);
    assert.match(report.members[1].warning, expected);
  }
});

test("a supervised command distinguishes a confirmed launch refusal from loss after dispatch", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const refused = runOnSpan(span, "/missing");
  const root = await alpha.next();
  await alpha.emit({ t: "exit", id: root.id, error: "not found", neverStarted: true });
  assert.equal((await refused).neverStarted, true);
  const lost = runOnSpan(span, "/bin/true");
  await alpha.next();
  alpha.finish({ error: "connection reset" });
  const result = await lost;
  assert.match(result.error, /connection reset/);
  assert.equal(result.neverStarted, undefined);
  await span.close();
});

test("a command the agent would refuse is rejected by its own run, and the span runs the next one", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  await assert.rejects(runOnSpan(span, "/bin/true", [], { cwd: "relative" }), { name: "TypeError", message: /Invalid span command/ });
  for (const invalid of [{ argv: [] }, { argv: "/bin/true" }, { argv: null }, { env: "PATH=/bin" }, { env: null }]) {
    await assert.rejects(span.run({ ...command, ...invalid }), { name: "TypeError", message: /Invalid span command/ });
  }
  const ran = runOnSpan(span, "/bin/true");
  const root = await alpha.next();
  assert.deepEqual(root, { t: "spawn", id: root.id, path: "/bin/true", argv: ["/bin/true"], env: [], cwd: "", stdin: "null-device", supervise: true });
  await alpha.exit(root.id, { status: 0 });
  assert.equal((await ran).exitCode, 0);
  assert.equal((await span.close()).error, undefined);
});

test("aborting a queued command does not let a later command start beside the running one", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const first = span.run(command);
  const abort = new AbortController();
  const second = span.run(command, { signal: abort.signal });
  const third = span.run({ ...command, argv: ["/bin/true"] });
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  abort.abort(new Error("dropped"));
  await assert.rejects(second, /dropped/);
  await new Promise(setImmediate);
  assert.equal(alpha.pending, 0, "the third command waits for the first");
  await alpha.exit(root.id, { status: 0 });
  await first;
  const next = await alpha.next();
  assert.deepEqual(next.argv, ["/bin/true"]);
  await alpha.exit(next.id, { status: 0 });
  assert.deepEqual((await third).exit, { status: 0 });
  await span.close();
});

test("an aborted command settles only once the processes it placed have exited, and refuses a placement asked for after the kill", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const [alpha, beta] = members.values();
  const abort = new AbortController();
  let settled = false;
  const first = span.run(command, { signal: abort.signal });
  first.catch(() => {}).finally(() => { settled = true; });
  const second = span.run({ ...command, argv: ["/bin/true"] });
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("child"), root.id));
  assert.equal((await beta.next()).id, processId("child"));
  abort.abort(new Error("stop"));
  assert.deepEqual(await beta.next(), { t: "signal", id: root.id, signal: 9 });
  assert.deepEqual(await beta.next(), { t: "signal", id: processId("child"), signal: 9 });
  // An exec the origin redirected before the kill reached it asks for placement after the sweep.
  await alpha.emit(spawn(processId("late"), root.id));
  await alpha.exit(root.id, { signal: 9 });
  await new Promise(setImmediate);
  assert.equal(settled, false, "the run waits for the child it placed");
  const frames = [];
  while (alpha.pending) frames.push(await alpha.next());
  assert.ok(!frames.some(frame => frame.t === "spawn"), "the next command waits too");
  assert.deepEqual(frames.filter(frame => frame.id === processId("late")), [{ t: "exit", id: processId("late"), signal: 9, lost: true }]);
  assert.equal(beta.pending, 0, "the late exec was not placed");
  await beta.exit(processId("child"), { signal: 9 });
  await assert.rejects(first, /stop/);
  let next;
  while ((next = await alpha.next()).t !== "spawn");
  assert.deepEqual(next.argv, ["/bin/true"]);
  await alpha.exit(next.id, { status: 0 });
  assert.deepEqual((await second).exit, { status: 0 });
  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.deepEqual(report.records.map(record => record.id), [root.id, processId("child"), next.id]);
});

test("a settled command's process list stays as it was when the command settled", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const [alpha, beta] = members.values();
  const ran = runOnSpan(span, "/bin/sh", ["-c", "background"]);
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit(spawn(processId("left"), root.id));
  await beta.next();
  await alpha.exit(root.id, { status: 0 });
  const result = await ran;
  const settled = JSON.stringify(result);
  await beta.exit(processId("left"), { status: 0 });
  await alpha.next();
  await alpha.next();
  assert.equal(JSON.stringify(result), settled);
  assert.deepEqual(result.processes.map(record => record.id), [root.id]);
  assert.deepEqual((await span.close()).records.map(record => record.id), [root.id, processId("left")]);
});

async function sent(member) {
  await new Promise(setImmediate);
  const frames = [];
  while (member.pending) frames.push(await member.next());
  return frames;
}

test("an aborted command does not wait for its pending output callback, and the next command and close go on", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const abort = new AbortController();
  let called = 0;
  let settled = false;
  const first = span.run(command, { signal: abort.signal, output: () => { called++; return new Promise(() => {}); } });
  first.catch(() => {}).finally(() => { settled = true; });
  const second = span.run({ ...command, argv: ["/bin/true"] });
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  const chunk = Buffer.alloc(spanDataBytes, 65);
  for (let sent = 0; sent < spanWindowBytes; sent += spanDataBytes) await alpha.emit({ t: "out", id: root.id, fd: 1, data: chunk });
  abort.abort(new Error("stop"));
  // The guest's writer waits for credit before it can reach end of file, so the hub returns what it holds.
  assert.deepEqual(await sent(alpha), [{ t: "signal", id: root.id, signal: 9 }, { t: "credit", id: root.id, fd: 1, bytes: spanWindowBytes }]);
  await alpha.emit({ t: "out", id: root.id, fd: 2, data: chunk });
  assert.deepEqual(await sent(alpha), [{ t: "credit", id: root.id, fd: 2, bytes: spanDataBytes }]);
  await alpha.exit(root.id, { signal: 9 });
  await new Promise(setImmediate);
  assert.equal(settled, true, "the run settles with the callback still pending");
  await assert.rejects(first, /stop/);
  assert.equal(called, 1, "the callback gets nothing after the abort");
  const next = await alpha.next();
  assert.deepEqual(next.argv, ["/bin/true"]);
  await alpha.exit(next.id, { status: 0 });
  assert.deepEqual((await second).exit, { status: 0 });
  assert.equal((await span.close()).error, undefined);
});

test("close does not wait for an output callback, and a callback that fails rejects only its own run", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  const failed = span.run(command, { output: () => Promise.reject(new Error("callback broke")) });
  await alpha.hello();
  await alpha.next();
  const root = await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("a") });
  // A failed callback kills its command as an abort does. The span stays up for the next one.
  assert.deepEqual(await sent(alpha), [{ t: "signal", id: root.id, signal: 9 }, { t: "credit", id: root.id, fd: 1, bytes: 1 }]);
  await alpha.exit(root.id, { signal: 9 });
  await assert.rejects(failed, /callback broke/);

  const release = Promise.withResolvers();
  const held = span.run(command, { output: () => release.promise });
  const next = await alpha.next();
  await alpha.emit({ t: "out", id: next.id, fd: 1, data: Buffer.from("a") });
  await alpha.exit(next.id, { status: 0 });
  const report = await span.close();
  assert.equal(report.error, undefined, "close reports the members with the callback still pending");
  release.reject(new Error("late"));
  await assert.rejects(held, /late/);
});

function stalledSource() {
  const source = {
    returned: false,
    [Symbol.asyncIterator]() { return this; },
    next: () => new Promise(() => {}),
    return() { source.returned = true; return Promise.resolve({ done: true, value: undefined }); },
  };
  return source;
}

const settledTurn = () => new Promise(setImmediate);

test("a stdin source stalled in next is returned when its command ends, is aborted or loses its span", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();

  const ended = stalledSource();
  const exits = runOnSpan(span, "/bin/true", [], { stdin: ended });
  const first = await alpha.next();
  await alpha.exit(first.id, { status: 0 });
  assert.equal((await exits).exitCode, 0);
  await settledTurn();
  assert.equal(ended.returned, true);

  const aborted = stalledSource();
  const abort = new AbortController();
  const stopped = runOnSpan(span, "/bin/true", [], { stdin: aborted, signal: abort.signal });
  const second = await alpha.next();
  abort.abort(new Error("stop"));
  await settledTurn();
  assert.equal(aborted.returned, true);
  await alpha.exit(second.id, { signal: 9 });
  await assert.rejects(stopped, /stop/);

  const lost = stalledSource();
  const failing = runOnSpan(span, "/bin/true", [], { stdin: lost });
  await sent(alpha);
  alpha.finish({ error: "connection reset" });
  assert.match((await failing).error, /connection reset/);
  await settledTurn();
  assert.equal(lost.returned, true);
});

class Payload extends Uint8Array {}
class Listener {}

test("a span keeps no command's input, callbacks or output once the command has settled", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const once = async () => {
    const listener = new Listener();
    const ran = runOnSpan(span, "/bin/cat", [], { stdin: new Payload(4096), onStderr: () => void listener });
    const root = await alpha.next();
    await alpha.next();
    await alpha.next();
    await alpha.emit({ t: "out", id: root.id, fd: 2, data: Buffer.from("a") });
    await alpha.next();
    await alpha.exit(root.id, { status: 0 });
    assert.equal((await ran).exitCode, 0);
  };
  for (let command = 0; command < 3; command++) await once();
  // queryObjects collects garbage before it counts, so the counts do not depend on when a collection runs.
  assert.deepEqual([queryObjects(Payload, { format: "count" }), queryObjects(Listener, { format: "count" })], [0, 0]);
  assert.equal((await span.close()).records.length, 3);
});

test("collected output keeps a leading byte order mark and cuts at the cap on a whole character", async t => {
  const { members, span } = scripted(t, { alpha: 1 }, { session: true });
  const alpha = members.get("alpha");
  await alpha.hello();
  await alpha.next();
  const marked = runOnSpan(span, "/bin/true");
  let root = await alpha.next();
  await alpha.emit({ t: "out", id: root.id, fd: 1, data: Buffer.from("\uFEFFA") });
  await alpha.next();
  await alpha.exit(root.id, { status: 0 });
  assert.equal((await marked).stdout, "\uFEFFA");

  const cut = runOnSpan(span, "/bin/true");
  root = await alpha.next();
  const bytes = Buffer.concat([Buffer.alloc(1_048_575, 120), Buffer.from("\u{1F600}")]);
  for (let at = 0; at < bytes.length; at += spanDataBytes) {
    await alpha.emit({ t: "out", id: root.id, fd: 1, data: bytes.subarray(at, at + spanDataBytes) });
    await alpha.next();
  }
  await alpha.exit(root.id, { status: 0 });
  const result = await cut;
  assert.equal(result.stdout.length, 1_048_575);
  assert.equal(result.stdout.isWellFormed(), true);
  assert.deepEqual(result.truncated, { stdout: true, stderr: false });
  await span.close();
});

test("a span says when every member's guest has ended, whether it closed, failed or was cancelled", async t => {
  const outer = new AbortController();
  const cancelled = scripted(t, { alpha: 1, beta: 1 }, { session: true, signal: outer.signal });
  await Promise.all([...cancelled.members.values()].map(member => member.hello()));
  outer.abort(new Error("caller stopped"));
  await cancelled.span.ended();
  assert.deepEqual(await cancelled.members.get("beta").stopped, { error: "cancelled by hub" });

  const lost = scripted(t, { alpha: 1, beta: 1 }, { session: true });
  await Promise.all([...lost.members.values()].map(member => member.hello()));
  lost.members.get("alpha").finish({ error: "connection reset" });
  await lost.span.ended();
  assert.deepEqual(await lost.members.get("beta").stopped, { error: "cancelled by hub" });

  const closed = scripted(t, { alpha: 1 }, { session: true });
  await closed.members.get("alpha").hello();
  await closed.span.close();
  await closed.span.ended();
});

test("a long persistent session keeps routing indexes bounded by live work and surviving roots", async t => {
  const snapshots = [];
  const { members, span } = scripted(t, { alpha: 1, beta: 2 }, { session: true, routingObserver: snapshot => snapshots.push(snapshot) });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next();

  const commands = 200;
  let liveRoot;
  let survivingChild;
  for (let index = 0; index < commands; index++) {
    const run = span.run(command);
    const root = await alpha.next();
    const child = spawn(processId(`worker-${index}`), root.id);
    await alpha.emit(child);
    assert.deepEqual(await beta.next(), child);
    await beta.exit(child.id, { status: 0 });
    await alpha.next();
    await alpha.next();
    if (index === commands - 1) {
      survivingChild = spawn(processId("surviving-descendant"), root.id);
      await alpha.emit(survivingChild);
      assert.deepEqual(await beta.next(), survivingChild);
      liveRoot = root;
    }
    await alpha.exit(root.id, { status: 0 });
    const result = await run;
    assert.equal(result.exit.status, 0);
    assert.equal(result.records.length, 2);
  }

  await settledTurn();
  const quiet = snapshots.at(-1);
  assert.equal(quiet.activeProcesses, 1, "the detached descendant is still live");
  assert.equal(quiet.rootOwners, commands, "every root remains available to late descendant placements");

  // The surviving descendant's root can still authorize a late placement after its root command and all ordinary
  // remote children have settled.
  const late = spawn(processId("late-from-survivor"), liveRoot.id);
  await alpha.emit(late);
  assert.deepEqual(await beta.next(), late);
  await beta.exit(late.id, { status: 0 });
  await alpha.next();
  await alpha.next();
  await beta.exit(survivingChild.id, { status: 0 });
  await alpha.next();
  await alpha.next();

  await alpha.emit({ t: "credit", id: liveRoot.id, fd: 0, bytes: 1 });
  await settledTurn();

  const report = await span.close();
  assert.equal(report.error, undefined);
  assert.equal(report.records.length, commands * 2 + 2);
  assert.equal(report.records.filter(record => record.id === liveRoot.id).length, 1);
});

test("the hub tells the origin what the other members report and sends a spawn to the one with the lower reading", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 2, gamma: 2 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 0, routed: 0, members: ["beta-linux", "gamma-linux"] });
  const root = await alpha.next();
  // Both peers have 2 vCPUs and the hub has sent them nothing, but beta's guest shows two runnable tasks.
  await beta.emit({ t: "load", running: 2, started: 0 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 2, routed: 0, members: ["beta-linux", "gamma-linux"] });
  await alpha.emit(spawn(processId("first"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("first"), root.id));
  // Gamma has not reported, so the hub counts what it sent: gamma has one free vCPU left and beta none.
  await alpha.emit(spawn(processId("second"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("second"), root.id));
  // Beta's reading drops to nothing. The frame still counts the two spawns the hub sent gamma, which gamma has not reported.
  await beta.emit({ t: "load", running: 0, started: 0 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 2, routed: 2, members: ["beta-linux", "gamma-linux"] });
  await alpha.emit(spawn(processId("third"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("third"), root.id));
  // Gamma's report shows the two spawns it had started, so the frame counts them once, by its reading, and beta's third by the hub.
  await gamma.emit({ t: "load", running: 2, started: 2 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 3, routed: 3, members: ["beta-linux", "gamma-linux"] });
  for (const id of ["first", "second", "third"]) {
    const member = id === "third" ? beta : gamma;
    await member.exit(processId(id), { status: 0 });
    assert.equal((await alpha.next()).t, "stats");
    assert.equal((await alpha.next()).t, "exit");
  }
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  await span.ended();
});

test("a placed job that sleeps still counts, so jobs started together spread over idle members", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 6, gamma: 6 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next();
  const root = await alpha.next();
  const placed = { beta: [], gamma: [] };
  for (const [name, member] of [["first", beta], ["second", gamma], ["third", beta], ["fourth", gamma]]) {
    await alpha.emit(spawn(processId(name), root.id));
    assert.deepEqual(await member.next(), spawn(processId(name), root.id), `${name} went to the other member`);
    placed[member === beta ? "beta" : "gamma"].push(name);
    // The job has started and waits for something, so its guest has no runnable task.
    await member.emit({ t: "load", running: 0, started: placed[member === beta ? "beta" : "gamma"].length });
    assert.equal((await alpha.next()).t, "capacity");
  }
  for (const [member, names] of [[beta, placed.beta], [gamma, placed.gamma]]) {
    for (const name of names) {
      await member.exit(processId(name), { status: 0 });
      assert.equal((await alpha.next()).t, "stats");
      assert.equal((await alpha.next()).t, "exit");
    }
  }
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  await span.ended();
});

test("a pinned spawn runs on the one other member that advertised its name, whatever the load", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 8, gamma: 1 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  const names = ["beta-linux", "gamma-linux"];
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 9, running: 0, routed: 0, members: names });
  const root = await alpha.next();
  // Gamma is the last member, has one vCPU and reports it full. Beta has eight free. Load would send everything to beta.
  await gamma.emit({ t: "load", running: 4, started: 0 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 9, running: 4, routed: 0, members: names });
  const pinned = (name, target) => ({ ...spawn(processId(name), root.id), target, stdin: "null-device" });
  await alpha.emit(pinned("first", "gamma-linux"));
  assert.deepEqual(await gamma.next(), pinned("first", "gamma-linux"));
  await alpha.emit(pinned("second", "gamma-linux"));
  assert.deepEqual(await gamma.next(), pinned("second", "gamma-linux"));
  await alpha.emit(pinned("third", "beta-linux"));
  assert.deepEqual(await beta.next(), pinned("third", "beta-linux"));
  await alpha.emit(spawn(processId("unpinned"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("unpinned"), root.id));
  // A name no other member advertised is answered with a kill. The origin runs what names it and never sends it here,
  // and a provider's name is not the name its member advertised.
  for (const [name, target] of [["nobody", "delta-linux"], ["origin", "alpha-linux"], ["provider", "gamma"], ["case", "Gamma-linux"]]) {
    await alpha.emit(pinned(name, target));
    assert.deepEqual(await alpha.next(), { t: "exit", id: processId(name), signal: 9, lost: true });
  }
  assert.deepEqual([beta.pending, gamma.pending], [0, 0], "a spawn whose name matched no member was placed nowhere");
  // The refused spawns still count as routed, so the origin stops counting them as on their way.
  await gamma.emit({ t: "load", running: 2, started: 2 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 9, running: 4, routed: 8, members: names });
  await finish(alpha, root, result, span, [[gamma, "first"], [gamma, "second"], [beta, "third"], [beta, "unpinned"]]);
  const placed = Object.fromEntries((await result).records.map(record => [record.id, record.member]));
  assert.deepEqual(placed, { [processId("first")]: "gamma-linux", [processId("second")]: "gamma-linux",
    [processId("third")]: "beta-linux", [processId("unpinned")]: "beta-linux", [root.id]: "alpha-linux" });
});

test("a pinned spawn whose name two members advertised runs on neither", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 2, gamma: 2 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello("worker"), gamma.hello("worker")]);
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 0, routed: 0, members: ["worker", "worker"] });
  const root = await alpha.next();
  await alpha.emit({ ...spawn(processId("pinned"), root.id), target: "worker" });
  assert.deepEqual(await alpha.next(), { t: "exit", id: processId("pinned"), signal: 9, lost: true });
  assert.deepEqual([beta.pending, gamma.pending], [0, 0]);
  await alpha.emit(spawn(processId("unpinned"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("unpinned"), root.id));
  await finish(alpha, root, result, span, [[beta, "unpinned"]]);
  assert.deepEqual((await result).records.map(record => record.id), [processId("unpinned"), root.id]);
});

test("a pinned spawn asked for after its command was killed is refused, and one lost with its member is not placed again", async t => {
  const { members, span } = scripted(t, { alpha: 1, beta: 1, gamma: 1 }, { session: true });
  const [alpha, beta, gamma] = members.values();
  const abort = new AbortController();
  const first = span.run(command, { signal: abort.signal });
  const second = span.run({ ...command, argv: ["/bin/true"] });
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next();
  const root = await alpha.next();
  const pinned = (name, owner) => ({ ...spawn(processId(name), owner), target: "gamma-linux" });
  abort.abort(new Error("stop"));
  await alpha.emit(pinned("late", root.id));
  await alpha.exit(root.id, { signal: 9 });
  await assert.rejects(first, /stop/);
  const frames = [];
  let next;
  while ((next = await alpha.next()).t !== "spawn") frames.push(next);
  assert.deepEqual(frames.filter(frame => frame.id === processId("late")), [{ t: "exit", id: processId("late"), signal: 9, lost: true }]);
  assert.equal(gamma.pending, 0, "the killed command's pin was not placed");

  await alpha.emit(pinned("lost", next.id));
  assert.deepEqual(await gamma.next(), pinned("lost", next.id));
  gamma.finish({ error: "connection reset" });
  await tellsOrigin(alpha, [processId("lost")], gamma, { remote: 1, running: 0, routed: 2, members: ["beta-linux"] });
  assert.equal(beta.pending, 0, "the lost pin was not sent to the member that remained");
  await alpha.exit(next.id, { status: 0 });
  const result = await second;
  assert.deepEqual(result.exit, { status: 0 });
  assert.match(result.records[0].exit.error, /gamma-linux.*connection reset/);
  await span.close();
});

// Ends every process a test placed, so that the span can close.
async function finish(alpha, root, result, span, exits) {
  for (const [member, id] of exits) {
    await member.exit(processId(id), { status: 0 });
    assert.equal((await alpha.next()).t, "stats");
    assert.equal((await alpha.next()).t, "exit");
  }
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  await span.ended();
}

test("a report from one peer does not erase what the hub sent another", async t => {
  const { members, span, result } = scripted(t, { alpha: 2, beta: 8, gamma: 2 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next(); // capacity
  const root = await alpha.next();
  for (const id of ["one", "two", "three"]) {
    await alpha.emit(spawn(processId(id), root.id));
    assert.deepEqual(await beta.next(), spawn(processId(id), root.id));
  }
  // Gamma shows one runnable task. Beta has reported nothing, so its three spawns still count.
  await gamma.emit({ t: "load", running: 1, started: 0 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 10, running: 4, routed: 3, members: ["beta-linux", "gamma-linux"] });
  await finish(alpha, root, result, span, [[beta, "one"], [beta, "two"], [beta, "three"]]);
});

test("a report built before the hub sent a spawn leaves that spawn counted", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 1, gamma: 1 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next(); // capacity
  const root = await alpha.next();
  await alpha.emit(spawn(processId("one"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("one"), root.id));
  // Beta took this reading before the spawn reached it, so the report arrives after the spawn left the hub and shows none of it.
  await beta.emit({ t: "load", running: 0, started: 0 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 2, running: 1, routed: 1, members: ["beta-linux", "gamma-linux"] });
  // Beta's one vCPU is taken by the spawn it has not shown, so the next one goes to gamma.
  await alpha.emit(spawn(processId("two"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("two"), root.id));
  // A report built after the spawn arrived shows it in the reading, and counts it once.
  await beta.emit({ t: "load", running: 1, started: 1 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 2, running: 2, routed: 2, members: ["beta-linux", "gamma-linux"] });
  await finish(alpha, root, result, span, [[beta, "one"], [gamma, "two"]]);
});

test("the last reading wins between spawns, and a spawn that exits before a report is not counted by it", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 2 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next(); // capacity
  const root = await alpha.next();
  await alpha.emit(spawn(processId("one"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("one"), root.id));
  // The spawn ends before any report. A report that counts it afterwards has nothing left to take out.
  await beta.exit(processId("one"), { status: 0 });
  assert.equal((await alpha.next()).t, "stats");
  assert.equal((await alpha.next()).t, "exit");
  await beta.emit({ t: "load", running: 0, started: 1 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 2, running: 0, routed: 1, members: ["beta-linux"] });
  // Two reports with no spawn between them: the second reading replaces the first.
  await beta.emit({ t: "load", running: 3, started: 1 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 2, running: 3, routed: 1, members: ["beta-linux"] });
  await beta.emit({ t: "load", running: 1, started: 1 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 2, running: 1, routed: 1, members: ["beta-linux"] });
  await finish(alpha, root, result, span, []);
});

test("a member cannot report starting spawns the hub never sent", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next(); // capacity
  const root = await alpha.next();
  await beta.emit({ t: "load", running: 0, started: 1 });
  await alpha.exit(root.id, { status: 0 });
  assert.match((await result).members[1].warning, /provider beta.*never sent/);
});

test("the origin may not report load", async t => {
  const { members, result } = scripted(t, { alpha: 1, beta: 1 });
  const [alpha, beta] = members.values();
  await Promise.all([alpha.hello(), beta.hello()]);
  await alpha.next(); // capacity
  await alpha.next(); // root
  await alpha.emit({ t: "load", running: 1, started: 0 });
  assert.match((await result).exit.error, /provider alpha.*unexpected load/);
});

test("a placed process that exits before its member's next report stops counting as the member's load", async t => {
  const { members, span, result } = scripted(t, { alpha: 1, beta: 2, gamma: 2 });
  const [alpha, beta, gamma] = members.values();
  await Promise.all([alpha.hello(), beta.hello(), gamma.hello()]);
  await alpha.next(); // capacity
  const root = await alpha.next();
  // Beta takes the first spawn, being first of two equal members, and gamma the second.
  await alpha.emit(spawn(processId("one"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("one"), root.id));
  await alpha.emit(spawn(processId("two"), root.id));
  assert.deepEqual(await gamma.next(), spawn(processId("two"), root.id));
  // Beta's process sleeps and ends with no report. The hub stops counting it, so beta is the free member again.
  await beta.exit(processId("one"), { status: 0 });
  assert.equal((await alpha.next()).t, "stats");
  assert.equal((await alpha.next()).t, "exit");
  await alpha.emit(spawn(processId("three"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("three"), root.id));
  // Both members now count one placed process and tie, so the first takes the next.
  await alpha.emit(spawn(processId("four"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("four"), root.id));
  // A report ends the count of what was sent before it: gamma shows its process, and beta still has two sent.
  await gamma.emit({ t: "load", running: 2, started: 1 });
  assert.deepEqual(await alpha.next(), { t: "capacity", remote: 4, running: 4, routed: 4, members: ["beta-linux", "gamma-linux"] });
  await alpha.emit(spawn(processId("five"), root.id));
  assert.deepEqual(await beta.next(), spawn(processId("five"), root.id));
  for (const [member, id] of [[gamma, "two"], [beta, "three"], [beta, "four"], [beta, "five"]]) {
    await member.exit(processId(id), { status: 0 });
    assert.equal((await alpha.next()).t, "stats");
    assert.equal((await alpha.next()).t, "exit");
  }
  await alpha.exit(root.id, { status: 0 });
  assert.deepEqual((await result).exit, { status: 0 });
  await span.ended();
});

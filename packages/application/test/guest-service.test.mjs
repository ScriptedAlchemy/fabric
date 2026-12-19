import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { capability, Int, struct, unary } from "../src/contract.ts";
import { createApplicationFabric } from "../src/fabric.ts";
import { createGuestServiceLoader } from "../src/guest-service.ts";
import { createLocalApplicationHost } from "../src/local-host.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../src/transport.ts";

const worker = fileURLToPath(new URL("../../../demos/services/guest-counter.py", import.meta.url));
const release = "a".repeat(64);
const Counter = capability("example.guest-counter", 1, {
  add: unary(Int, Int),
  status: unary(struct({}), struct({ pid: Int, total: Int, updates: Int, items: Int, streams: Int })),
});
const descriptor = {
  ...Counter.descriptor,
  verbs: [
    ...Counter.descriptor.verbs,
    { name: "count", description: "Count", input: Int.schema, output: Int.schema, stream: true },
    { name: "watch", description: "Watch", input: struct({}).schema, output: Int.schema, stream: true },
  ],
};

function processRunner() {
  const children = [];
  const ended = [];
  return {
    children,
    ended,
    async run(command, args, options) {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
      children.push(child);
      using cancel = addAbortListener(options.signal, () => child.kill());
      if (options.signal.aborted) child.kill();
      child.stdout.on("data", chunk => {
        for (const byte of chunk) options.onStdout(Uint8Array.of(byte));
      });
      void pipeline(options.stdin, child.stdin, { signal: options.signal }).catch(() => {});
      const [code] = await once(child, "close");
      ended.push(child.pid);
      options.signal.throwIfAborted();
      return { exitCode: code };
    },
  };
}

function load(runner, args = [worker], serviceDescriptor = descriptor) {
  return createGuestServiceLoader({ runner, command: "python3", args: ["-u", ...args], descriptor: serviceDescriptor, release });
}

function request(signal = new AbortController().signal) {
  return [{ capability: descriptor.id, release, contractVersion: 1 }, { signal, resources: {}, dependencies: {} }];
}

test("typed calls keep state in a single Python command and service close waits for its exit", async () => {
  const runner = processRunner();
  const host = createLocalApplicationHost({ id: "guest", load: load(runner, [worker], Counter.descriptor) });
  await using fabric = createApplicationFabric({ hosts: [host] });
  const counter = await fabric.create({ name: "counter", contract: Counter, release });
  assert.equal(await counter.add(4), 4);
  const first = await counter.status({});
  assert.equal(await counter.add(8), 12);
  assert.deepEqual(await counter.status({}), { ...first, total: 12, updates: 2 });
  assert.deepEqual(runner.children.map(child => child.pid), [first.pid]);
  await counter.close();
  assert.deepEqual(runner.ended, [first.pid]);
  await assert.rejects(counter.add(2), { code: "observer-detached" });
});

test("Python streams produce one item per pull and release the iterator on return", async () => {
  const runner = processRunner();
  const service = await load(runner)(...request());
  try {
    const calls = service.stream("count", 3)[Symbol.asyncIterator]();
    assert.equal((await service.invoke("status", {})).items, 0);
    assert.deepEqual(await calls.next(), { done: false, value: 1 });
    assert.equal((await service.invoke("status", {})).items, 1);
    assert.deepEqual(await calls.next(), { done: false, value: 2 });
    assert.deepEqual(await calls.return(), { done: true, value: undefined });
    assert.deepEqual(await calls.next(), { done: true, value: undefined });
    assert.deepEqual({ ...await service.invoke("status", {}) }, {
      pid: runner.children[0].pid, total: 0, updates: 0, items: 2, streams: 0,
    });
    const values = [];
    for await (const item of service.stream("count", 2)) values.push(item);
    assert.deepEqual(values, [1, 2]);
    assert.equal((await service.invoke("status", {})).streams, 0);
  } finally {
    await service.close();
  }
  assert.deepEqual(runner.ended, [runner.children[0].pid]);
});

test("an unacknowledged stream cancellation stops the guest command and rejects later calls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cancelled = Promise.withResolvers();
  const service = await load({
    async run(command, args, { onStdout, stdin, signal }) {
      const reply = message => onStdout(Buffer.from(JSON.stringify(message) + "\n"));
      reply({ type: "ready", version: 1 });
      for await (const bytes of stdin) {
        const { type, id } = JSON.parse(Buffer.from(bytes).toString());
        if (type === "start") reply({ type: "item", id, value: 1 });
        else if (type === "cancel") cancelled.resolve();
      }
      signal.throwIfAborted();
      assert.fail("The guest must be stopped");
    },
  })(...request());
  const stream = service.stream("count", 3)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value, 1);
  const returned = assert.rejects(stream.return(), { code: "guest-cancel-timeout" });
  await cancelled.promise;
  t.mock.timers.tick(DEFAULT_REQUEST_TIMEOUT_MS);
  await returned;
  await assert.rejects(service.invoke("add", 1), { code: "guest-cancel-timeout" });
  await service.close();
});

test("aborting and returning pending Python stream pulls cancel the guest iterator", async () => {
  const service = await load(processRunner())(...request());
  try {
    const controller = new AbortController();
    const watch = service.stream("watch", {}, { signal: controller.signal })[Symbol.asyncIterator]();
    const reason = new Error("stop watching");
    const pulling = assert.rejects(watch.next(), error => error === reason);
    assert.equal((await service.invoke("status", {})).streams, 1);
    controller.abort(reason);
    await pulling;
    await watch.return();
    assert.equal((await service.invoke("status", {})).streams, 0);

    const second = service.stream("watch", {})[Symbol.asyncIterator]();
    const pending = assert.rejects(second.next(), { code: "guest-cancelled" });
    assert.equal((await service.invoke("status", {})).streams, 1);
    await second.return();
    await pending;
    assert.equal((await service.invoke("status", {})).streams, 0);
    assert.equal(await service.invoke("add", 2), 2);
  } finally {
    await service.close();
  }
});

test("closing the service cancels a pending pull and awaits the command without restarting it", async () => {
  const runner = processRunner();
  const owner = new AbortController();
  const service = await load(runner)(...request(owner.signal));
  try {
    const watch = service.stream("watch", {})[Symbol.asyncIterator]();
    const reason = new Error("owner stopped");
    const pending = assert.rejects(watch.next(), error => error === reason);
    assert.equal((await service.invoke("status", {})).streams, 1);
    owner.abort(reason);
    await pending;
    await service.close();
    assert.deepEqual(runner.ended, [runner.children[0].pid]);
    await assert.rejects(service.invoke("status", {}), error => error === reason);
    assert.equal(runner.children.length, 1);
  } finally {
    await service.close();
  }
});

test("the active request limit releases a slot only after a cancelled pull is cleaned up", async () => {
  const service = await load(processRunner())(...request());
  try {
    const watches = Array.from({ length: 32 }, () => service.stream("watch", {})[Symbol.asyncIterator]());
    const cancelled = watches.map(watch => assert.rejects(watch.next(), { code: "guest-cancelled" }));
    await assert.rejects(service.invoke("add", 1), { code: "guest-busy" });
    await watches[0].return();
    assert.equal((await service.invoke("status", {})).streams, 31);
    await Promise.all(watches.slice(1).map(watch => watch.return()));
    await Promise.all(cancelled);
    assert.equal((await service.invoke("status", {})).streams, 0);
  } finally {
    await service.close();
  }
});

const ready = 'print(\'{"type":"ready","version":1}\')';

test("guest values are schema checked and an invalid stream item cancels its stream", async () => {
  const runner = processRunner();
  const service = await load(runner, ["-c", `
import json, sys
${ready}
for line in sys.stdin:
    request = json.loads(line)
    kind = {"call": "value", "start": "item", "cancel": "cancelled"}[request["type"]]
    response = {"type": kind, "id": request["id"]}
    if kind != "cancelled":
        response["value"] = "mauvais échantillon"
    print(json.dumps(response, ensure_ascii=False))
`])(...request());
  try {
    await assert.rejects(service.invoke("add", 3), { code: "invalid-output" });
    const items = service.stream("count", 2)[Symbol.asyncIterator]();
    await assert.rejects(items.next(), { code: "invalid-output" });
    await items.return();
    await assert.rejects(service.invoke("count", 2), { code: "unknown-verb" });
    await assert.rejects(service.stream("add", 2)[Symbol.asyncIterator]().next(), { code: "unknown-verb" });
  } finally {
    await service.close();
  }
});

test("process exit fails in-flight and later calls without a replay", async () => {
  const runner = processRunner();
  const service = await load(runner, ["-c", `import sys\n${ready}\nsys.stdin.readline()\nsys.exit(3)`])(...request());
  try {
    await assert.rejects(service.invoke("add", 6), { code: "guest-exit" });
    await assert.rejects(service.invoke("add", 6), { code: "guest-exit" });
    assert.equal(runner.children.length, 1);
  } finally {
    await service.close();
  }
});

test("a mismatched release and an oversized protocol frame are refused", async () => {
  const runner = processRunner();
  const loader = load(runner, ["-c", 'print("x" * 65537)\ninput()']);
  const [wanted, context] = request();
  await assert.rejects(loader({ ...wanted, release: "b".repeat(64) }, context), { code: "service-mismatch" });
  assert.equal(runner.children.length, 0);
  await assert.rejects(loader(wanted, context), { code: "guest-protocol" });
  assert.deepEqual(runner.ended, [runner.children[0].pid]);
});

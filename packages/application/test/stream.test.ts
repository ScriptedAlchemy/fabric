import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import type { FabricRemoteGate } from "@fabric/client";
import type { CapabilityDescriptor } from "@fabric/contract";
import { Int, Null, capability, enumeration, struct, stream, unary } from "../src/contract.ts";
import { expose as exposeService } from "../src/expose.ts";
import { createApplicationFabric, createApplicationLoader, createLocalApplicationHost } from "../src/index.ts";
import type { ApplicationCallOptions, ApplicationModuleLoader, TypedServiceHandle } from "../src/index.ts";

const release = "a".repeat(64);

const Feed = capability("demo.feed", 1, {
  watch: stream(struct({ from: Int, count: Int, then: enumeration(["end", "wait", "invalid"]) }), Int, "Count upward on demand"),
  total: unary(Null, Int, "Read how many items were produced"),
});

const Relay = capability("demo.relay", 1, {
  sum: unary(Int, Int, "Add the first items of the feed"),
  first: unary(Null, Int, "Pull one item and leave the feed stream open"),
});

export async function typedFeed(feed: TypedServiceHandle<typeof Feed>): Promise<number[]> {
  const seen: number[] = [];
  for await (const item of feed.watch({ from: 1, count: 2, then: "end" })) seen.push(item);
  // @ts-expect-error A streaming verb returns its items, not a promise.
  void feed.watch({ from: 1, count: 2, then: "end" }).then;
  // @ts-expect-error The first item is an integer, not a string.
  feed.watch({ from: "1", count: 2, then: "end" });
  return seen;
}

interface Trace {
  readonly events: string[];
  produced: number;
  readonly waiting: PromiseWithResolvers<void>;
  readonly cleaned: PromiseWithResolvers<void>;
}

function trace(): Trace {
  return { events: [], produced: 0, waiting: Promise.withResolvers(), cleaned: Promise.withResolvers() };
}

function exposedFeed(log: Trace) {
  return exposeService(Feed, () => ({
    async *watch(input: { readonly from: number; readonly count: number; readonly then: "end" | "wait" | "invalid" }, options?: ApplicationCallOptions) {
      log.events.push("start");
      try {
        for (let index = 0; index < input.count; index++) {
          log.produced++;
          yield input.from + index;
        }
        if (input.then === "invalid") yield "four" as unknown as number;
        if (input.then === "wait") {
          const signal = options?.signal;
          log.waiting.resolve();
          await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
      } finally {
        log.events.push(options?.signal?.aborted === true ? "cancelled" : "cleanup");
        log.cleaned.resolve();
      }
    },
    total() { return log.produced; },
    close() { log.events.push("dispose"); },
  }));
}

/** Stands in for the release gate, which disposes the instance once its signal aborts. */
function gateFor(exposed: { readonly descriptor: CapabilityDescriptor; open(context: object): Promise<object> }): Pick<FabricRemoteGate, "open"> {
  return {
    async open(_request, options) {
      const instance = await exposed.open({ ...options?.context, signal: options?.signal });
      let closing: Promise<void> | undefined;
      const close = () => closing ??= Promise.resolve().then(() => Reflect.get(instance, "close").call(instance));
      options?.signal?.addEventListener("abort", () => { void close(); }, { once: true });
      return {
        release, contractVersion: 1, descriptor: exposed.descriptor, instance,
        invoke: (verb, input, callOptions) => Reflect.get(instance, "invoke").call(instance, verb, input, callOptions),
        close,
        [Symbol.asyncDispose]: close,
      };
    },
  };
}

function feedHost(log: Trace, id = "local") {
  return createLocalApplicationHost({ id, load: createApplicationLoader(gateFor(exposedFeed(log))) });
}

async function rejection(work: Promise<unknown>): Promise<{ readonly code?: unknown; readonly message?: unknown }> {
  return work.then(() => assert.fail("Expected a rejection"), error => error);
}

test("a streaming verb compiles to a flagged descriptor entry whose output is one item", () => {
  assert.deepEqual(Feed.descriptor.verbs.map(verb => [verb.name, verb.stream, verb.output]), [
    ["watch", true, Int.schema],
    ["total", undefined, Int.schema],
  ]);
  const unaryWatch = capability("demo.feed", 1, {
    watch: unary(Feed.verbs.watch.input, Int, "Count upward on demand"),
    total: Feed.verbs.total,
  });
  assert.equal(Feed.accepts(Feed.descriptor), true);
  assert.equal(Feed.accepts(unaryWatch.descriptor), false);
  assert.equal(unaryWatch.accepts(Feed.descriptor), false);
  assert.throws(() => capability("demo.feed", 1, { stream: unary(Int, Int) }), /reserved/);
  const raw = stream as (input: unknown, item: unknown) => unknown;
  assert.throws(() => raw(Int, { type: "integer" }), /stream\(\) item/);
});

test("expose starts a stream on its first pull, checks each item, and keeps unary and streaming verbs apart", async () => {
  const log = trace();
  const opened = await exposedFeed(log).open({});
  const streamVerb = Reflect.get(opened, "stream") as (verb: string, input: unknown) => AsyncIterable<unknown>;
  const invoke = Reflect.get(opened, "invoke") as (verb: string, input: unknown) => Promise<unknown>;

  const items = streamVerb("watch", { from: 5, count: 2, then: "end" });
  assert.deepEqual(log.events, []);
  const seen: unknown[] = [];
  for await (const item of items) seen.push(item);
  assert.deepEqual(seen, [5, 6]);
  const replayed: unknown[] = [];
  for await (const item of items) replayed.push(item);
  assert.deepEqual(replayed, []);
  assert.deepEqual(log.events, ["start", "cleanup"]);

  const invalid = streamVerb("watch", { from: 1, count: 1, then: "invalid" })[Symbol.asyncIterator]();
  assert.deepEqual(await invalid.next(), { done: false, value: 1 });
  assert.equal((await rejection(invalid.next())).code, "invalid-output");
  assert.deepEqual(log.events, ["start", "cleanup", "start", "cleanup"]);
  assert.deepEqual(await invalid.next(), { done: true, value: undefined });

  assert.equal((await rejection(invoke("watch", { from: 1, count: 1, then: "end" }))).code, "unknown-verb");
  assert.equal((await rejection(streamVerb("total", null)[Symbol.asyncIterator]().next())).code, "unknown-verb");
  assert.equal((await rejection(streamVerb("watch", { from: "1" })[Symbol.asyncIterator]().next())).code, "invalid-input");
  assert.equal(log.events.length, 4);

  const NotIterable = exposeService(Feed, () => ({
    watch: () => [1, 2] as unknown as AsyncIterable<number>,
    total: () => 0,
  }));
  const array = Reflect.get(await NotIterable.open({}), "stream")("watch", { from: 1, count: 1, then: "end" });
  assert.equal((await rejection(array[Symbol.asyncIterator]().next())).code, "invalid-output");

  await assert.rejects(exposeService(Feed, () => ({ async *watch() { yield 1; }, total: () => 0, stream() {} })).open({}), /supplies stream\(\)/);
  const Plain = capability("demo.plain", 1, { total: unary(Null, Int) });
  assert.equal(Reflect.get(await exposeService(Plain, () => ({ total: () => 0 })).open({}), "stream"), undefined);
});

test("a typed handle pulls a release-backed stream on demand and never replays it", async () => {
  const log = trace();
  const host = feedHost(log);
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const feed = await fabric.create({ name: "feed", contract: Feed });
    const items = feed.watch({ from: 1, count: 3, then: "end" });
    assert.deepEqual(log.events, []);
    const iterator = items[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), { done: false, value: 1 });
    assert.equal(log.produced, 1);
    const rest: number[] = [];
    for await (const item of items) rest.push(item);
    assert.deepEqual(rest, [2, 3]);
    const replayed: number[] = [];
    for await (const item of items) replayed.push(item);
    assert.deepEqual(replayed, []);
    assert.deepEqual(log.events, ["start", "cleanup"]);
    assert.equal(await feed.total(null), 3);

    assert.equal((await rejection(feed.invoke("watch", { from: 1, count: 1, then: "end" }))).code, "unknown-verb");
    assert.equal((await rejection(host.invoke("feed", "watch", { from: 1, count: 1, then: "end" }))).code, "unknown-verb");
    assert.equal((await rejection(feed.stream("total", null)[Symbol.asyncIterator]().next())).code, "unknown-verb");
    assert.equal((await rejection(feed.stream("watch", { from: 1 })[Symbol.asyncIterator]().next())).code, "invalid-input");
    assert.equal((await rejection(host.stream("missing", "watch", {})[Symbol.asyncIterator]().next())).code, "service-missing");
    assert.deepEqual(log.events, ["start", "cleanup"]);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("an early return and an invalid item each return the producer once and leave the service usable", async () => {
  const log = trace();
  const host = feedHost(log);
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const feed = await fabric.create({ name: "feed", contract: Feed });
    for await (const item of feed.watch({ from: 1, count: 5, then: "end" })) {
      if (item === 2) break;
    }
    assert.deepEqual(log.events, ["start", "cleanup"]);
    assert.equal(log.produced, 2);

    const invalid = feed.watch({ from: 1, count: 1, then: "invalid" })[Symbol.asyncIterator]();
    assert.deepEqual(await invalid.next(), { done: false, value: 1 });
    assert.equal((await rejection(invalid.next())).code, "invalid-output");
    assert.deepEqual(log.events, ["start", "cleanup", "start", "cleanup"]);
    assert.equal(await feed.total(null), 3);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
  assert.deepEqual(log.events, ["start", "cleanup", "start", "cleanup", "dispose"]);
});

test("aborting a pending pull rejects the caller and returns the producer", async () => {
  const log = trace();
  const host = feedHost(log);
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const feed = await fabric.create({ name: "feed", contract: Feed });
    const call = new AbortController();
    const iterator = feed.watch({ from: 1, count: 1, then: "wait" }, call)[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), { done: false, value: 1 });
    const pending = iterator.next();
    await log.waiting.promise;
    await assert.rejects(iterator.next(), /pending pull/);
    call.abort(new Error("caller left"));
    await assert.rejects(pending, /caller left/);
    await log.cleaned.promise;
    await assert.rejects(iterator.next(), /caller left/);
    assert.deepEqual(log.events, ["start", "cancelled"]);

    const aborted = feed.watch({ from: 1, count: 1, then: "end" }, { signal: AbortSignal.abort(new Error("too late")) });
    await assert.rejects(aborted[Symbol.asyncIterator]().next(), /too late/);
    assert.deepEqual(log.events, ["start", "cancelled"]);
    assert.equal(await feed.total(null), 1);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("detaching an observer ends its idle stream and leaves the service to its owner", async () => {
  const log = trace();
  const host = feedHost(log);
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const owner = await fabric.create({ name: "feed", contract: Feed });
    const observer = await fabric.attach({ host: owner.info.host, name: owner.info.name }, Feed);
    const iterator = observer.watch({ from: 1, count: 2, then: "end" })[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), { done: false, value: 1 });
    observer.detach();
    await log.cleaned.promise;
    assert.equal((await rejection(iterator.next())).code, "observer-detached");
    assert.equal((await rejection(observer.watch({ from: 1, count: 1, then: "end" })[Symbol.asyncIterator]().next())).code, "observer-detached");
    assert.deepEqual(log.events, ["start", "cancelled"]);
    assert.equal(await owner.total(null), 1);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("closing a service returns its open streams before the capability is disposed", async () => {
  const log = trace();
  const host = feedHost(log);
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const feed = await fabric.create({ name: "feed", contract: Feed });
    const idle = feed.watch({ from: 1, count: 2, then: "end" })[Symbol.asyncIterator]();
    assert.deepEqual(await idle.next(), { done: false, value: 1 });
    const waiting = feed.stream("watch", { from: 7, count: 0, then: "wait" })[Symbol.asyncIterator]();
    const pending = waiting.next();
    const failure = rejection(pending);
    await log.waiting.promise;
    await fabric.close("feed");
    assert.deepEqual(log.events, ["start", "start", "cancelled", "cancelled", "dispose"]);
    assert.equal((await failure).code, "service-closed");
    assert.equal((await rejection(idle.next())).code, "service-closed");
    assert.equal((await rejection(host.stream("feed", "watch", { from: 1, count: 1, then: "end" })[Symbol.asyncIterator]().next())).code, "service-closed");
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("a stream requested before creation cannot borrow the new service's lifetime", async () => {
  const log = trace();
  const host = feedHost(log);
  await using fabric = createApplicationFabric({ hosts: [host] });
  const early = host.stream("future", "watch", { from: 1, count: 1, then: "end" });
  const feed = await fabric.create({ name: "future", contract: Feed });
  await assert.rejects(early[Symbol.asyncIterator]().next(), /not running/);
  assert.equal(await feed.total(null), 0);
  await fabric.dispose();
  await host.dispose();
});

test("a capability without a stream entry refuses a streaming verb instead of invoking it", async () => {
  const calls: string[] = [];
  const load: ApplicationModuleLoader = async () => ({
    release, contractVersion: 1, descriptor: Feed.descriptor, instance: {},
    async invoke(verb) { calls.push(verb); return 0; },
    async close() {},
  });
  const host = createLocalApplicationHost({ id: "local", load });
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const feed = await fabric.create({ name: "feed", contract: Feed });
    assert.equal((await rejection(feed.watch({ from: 1, count: 1, then: "end" })[Symbol.asyncIterator]().next())).code, "stream-unsupported");
    assert.deepEqual(calls, []);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("a dependent streams from a dependency on another host, and closing it returns the stream first", async () => {
  const log = trace();
  const left = feedHost(log, "left");
  let held: AsyncIterator<number> | undefined;
  const relay = exposeService(Relay, ({ dependencies }) => {
    const feed = dependencies?.feed as { watch(input: unknown): AsyncIterable<number> };
    return {
      async sum(count: number) {
        let total = 0;
        for await (const item of feed.watch({ from: 1, count, then: "end" })) total += item;
        return total;
      },
      async first() {
        held = feed.watch({ from: 10, count: 3, then: "end" })[Symbol.asyncIterator]();
        const pulled = await held.next();
        return pulled.done === true ? -1 : pulled.value;
      },
      close() { log.events.push("relay dispose"); },
    };
  });
  const right = createLocalApplicationHost({ id: "right", load: createApplicationLoader(gateFor(relay)) });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  try {
    await fabric.create({ name: "feed", contract: Feed, placement: { host: "left" } });
    const dependent = await fabric.create({ name: "relay", contract: Relay, placement: { host: "right" }, dependencies: { feed: "feed" } });
    assert.equal(await dependent.sum(3), 6);
    assert.deepEqual(log.events, ["start", "cleanup"]);
    assert.equal(await dependent.first(null), 10);
    assert.deepEqual(log.events, ["start", "cleanup", "start"]);
    await fabric.close("relay");
    assert.deepEqual(log.events.slice(3).toSorted(), ["cancelled", "relay dispose"]);
    assert.equal((await rejection(held!.next())).code, "service-closed");
    await fabric.close("feed");
    assert.equal(log.events.at(-1), "dispose");
  } finally {
    await fabric.dispose();
    await left.dispose();
    await right.dispose();
  }
});

test("the release loader lets the gate dispose only after its streams have returned", async () => {
  const request = { capability: "demo.feed" };
  const context = (signal: AbortSignal) => ({ signal, resources: {}, dependencies: {} });

  const starting = new AbortController();
  const never = createApplicationLoader({
    open: (_request, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }),
  });
  const loading = never(request, context(starting.signal));
  starting.abort(new Error("startup cancelled"));
  await assert.rejects(loading, /startup cancelled/);
  await assert.rejects(never(request, context(starting.signal)), /startup cancelled/);

  function opening(instance: object) {
    const seen = { closes: 0, signal: undefined as AbortSignal | undefined };
    const load = createApplicationLoader({
      async open(_request, options) {
        seen.signal = options?.signal;
        const close = async () => { seen.closes++; };
        return { release, contractVersion: 1, descriptor: Feed.descriptor, instance, invoke: async () => 0, close, [Symbol.asyncDispose]: close };
      },
    });
    return { seen, load };
  }
  function slowProducer() {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const instance = {
      async *stream() {
        try { yield 1; yield 2; } finally { entered.resolve(); await finish.promise; }
      },
    };
    return { entered, finish, ...opening(instance) };
  }
  const input = { from: 1, count: 2, then: "end" };

  const closed = opening({});
  const lifetime = new AbortController();
  const plain = await closed.load(request, context(lifetime.signal));
  assert.equal(plain.stream, undefined);
  await plain.close();
  lifetime.abort(new Error("after close"));
  await new Promise(setImmediate);
  assert.deepEqual([closed.seen.closes, closed.seen.signal?.aborted], [1, false]);

  const cancelled = slowProducer();
  const cancelling = new AbortController();
  const active = await cancelled.load(request, context(cancelling.signal));
  const pulled = active.stream?.("watch", input)[Symbol.asyncIterator]();
  assert.deepEqual(await pulled?.next(), { done: false, value: 1 });
  cancelling.abort(new Error("service closing"));
  await cancelled.entered.promise;
  await new Promise(setImmediate);
  assert.equal(cancelled.seen.signal?.aborted, false);
  const disposed = new Promise(resolve => cancelled.seen.signal?.addEventListener("abort", resolve, { once: true }));
  cancelled.finish.resolve();
  await disposed;
  assert.match(String(cancelled.seen.signal?.reason), /service closing/);
  await assert.rejects(Promise.resolve(pulled?.next()), /service closing/);

  const closing = slowProducer();
  const held = await closing.load(request, context(new AbortController().signal));
  const open = held.stream?.("watch", input)[Symbol.asyncIterator]();
  assert.deepEqual(await open?.next(), { done: false, value: 1 });
  const close = held.close();
  await closing.entered.promise;
  await new Promise(setImmediate);
  assert.equal(closing.seen.closes, 0);
  closing.finish.resolve();
  await close;
  assert.equal(closing.seen.closes, 1);
  assert.equal((await rejection(Promise.resolve(open?.next()))).code, "service-closed");

  const throwing = opening({ get stream(): never { throw new Error("stream getter"); } });
  const owner = new AbortController();
  await assert.rejects(throwing.load(request, context(owner.signal)), /stream getter/);
  owner.abort(new Error("after failure"));
  await new Promise(setImmediate);
  assert.deepEqual([throwing.seen.closes, throwing.seen.signal?.aborted], [1, false]);
});

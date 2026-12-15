import assert from "node:assert/strict";
import test from "node:test";
import type { CapabilityDescriptor, JsonValue } from "@fabric/contract";
import {
  capability,
  createApplicationFabric,
  createApplicationLoader,
  createLocalApplicationHost,
  Int,
  struct,
  unary,
} from "../src/index.ts";
import type {
  ApplicationModuleContext,
  ApplicationModuleLoader,
  ApplicationModuleRequest,
  LoadedApplicationCapability,
} from "../src/index.ts";

const firstRelease = "a".repeat(64);
const secondRelease = "b".repeat(64);

const counterVerbs = {
  add: unary(Int, Int, "Add an integer."),
  value: unary(struct({}), Int, "Read the counter."),
};
const Counter = capability("example.counter", 1, counterVerbs);
const Failure = capability("example.failure", 1, counterVerbs);

function descriptor(id: string): CapabilityDescriptor {
  return capability(id, 1, counterVerbs).descriptor;
}

interface Counter {
  total: number;
  add(amount: number): number;
}

function counterLoader(options: {
  readonly opened?: (instance: Counter, context: ApplicationModuleContext) => void;
  readonly closed?: (instance: Counter) => void | Promise<void>;
  readonly release?: () => string;
} = {}): ApplicationModuleLoader {
  return async (request, context) => {
    const instance: Counter = { total: 0, add(amount) { this.total += amount; return this.total; } };
    options.opened?.(instance, context);
    let closing: Promise<void> | undefined;
    return {
      release: request.release ?? options.release?.() ?? firstRelease,
      contractVersion: request.contractVersion ?? 1,
      descriptor: descriptor(request.capability),
      instance,
      async invoke(verb, input) {
        if (verb === "value") return instance.total;
        if (typeof input !== "number") throw new TypeError("Expected a number");
        return instance.add(input);
      },
      close() { closing ??= Promise.resolve().then(() => options.closed?.(instance)); return closing; },
    };
  };
}

test("local resources and dependencies keep object identity while instances preserve state", async () => {
  const resource = new Map<string, number>();
  const contexts: ApplicationModuleContext[] = [];
  const originals: Counter[] = [];
  const host = createLocalApplicationHost({ id: "local", resources: { store: resource }, load: counterLoader({
    opened(instance, context) { originals.push(instance); contexts.push(context); },
  }) });
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const count = await fabric.create({ name: "count", contract: Counter, resources: { cache: "store" }, placement: { near: "store" } });
    const dependent = await fabric.create({ name: "dependent", contract: Counter, dependencies: { count: "count" }, placement: { with: "count" } });
    assert.equal(count.local, originals[0]);
    assert.equal(contexts[0]?.resources.cache, resource);
    assert.equal(contexts[1]?.dependencies.count, originals[0]);
    assert.equal(dependent.info.host, "local");
    assert.equal(await count.invoke("add", 2), 2);
    assert.equal(await count.invoke("add", 3), 5);
    assert.equal(await count.invoke("value", {}), 5);
    await assert.rejects(count.invoke("add", "5"), /Expected|integer|number/i);
    assert.equal(await count.invoke("value", {}), 5);
    await assert.rejects(count.close(), /required by/);
    await dependent.close();
    await count.close();
  } finally { await fabric.dispose(); await host.dispose(); }
});

test("service submission snapshots nested options before placement and dependency awaits", async () => {
  const store = {};
  let context: ApplicationModuleContext | undefined;
  const local = createLocalApplicationHost({ id: "left", resources: { store }, load: counterLoader({
    opened(_, supplied) { context = supplied; },
  }) });
  const source = await local.create({ name: "source", capability: Counter.id });
  const colocate = await local.create({ name: "colocate", capability: Counter.id });
  const inspecting = Promise.withResolvers<void>(), continueInspection = Promise.withResolvers<void>();
  const left = { ...local, async inspect(name: string) {
    if (name === colocate.name) {
      inspecting.resolve();
      await continueInspection.promise;
    }
    return local.inspect(name);
  } };
  const right = createLocalApplicationHost({ id: "right", load: counterLoader() });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  const placement = { with: { host: "left", name: "colocate" } };
  const dependencies = { source: { host: "left", name: "source" } };
  const resources = { cache: "store" };
  const configuration = { nested: [{ value: 7 }] };
  try {
    const opening = fabric.create({ name: "client", contract: Counter, placement, dependencies, resources, configuration });
    placement.with.host = "right";
    configuration.nested[0]!.value = 8;
    await Promise.race([inspecting.promise, opening]);
    dependencies.source.name = "unrelated";
    resources.cache = "unrelated";
    configuration.nested.push({ value: 9 });
    continueInspection.resolve();
    const service = await opening;
    assert.equal(service.info.host, "left");
    assert.equal(context?.dependencies.source, local.localInstance(source.name));
    assert.equal(context?.resources.cache, store);
    assert.equal(JSON.stringify(context?.configuration), '{"nested":[{"value":7}]}');
  } finally {
    continueInspection.resolve();
    await fabric.dispose();
    await right.dispose();
    await local.dispose();
  }
});

test("detaching observers and disposing an attaching fabric preserve a host-owned service", async () => {
  const host = createLocalApplicationHost({ id: "shared", load: counterLoader() });
  await host.create({ name: "counter", capability: "example.counter" });
  const observer = createApplicationFabric({ hosts: [host] });
  const first = await observer.attach({ host: "shared", name: "counter" }, Counter);
  assert.equal(await first.invoke("add", 4), 4);
  first.detach();
  await assert.rejects(first.invoke("add", 1), /detached/);
  await assert.rejects(first.close(), /detached/);
  const second = await observer.attach({ host: "shared", name: "counter" }, Counter);
  assert.equal(await second.invoke("value", {}), 4);
  await observer.dispose();
  assert.equal(await host.invoke("counter", "add", 1), 5);
  await host.dispose();
});

test("an attachment awaiting inspect cannot create an observer after fabric disposal", async () => {
  const inspecting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let closed = 0;
  const host = createLocalApplicationHost({ id: "shared", load: counterLoader({ closed() { closed++; } }) });
  const fabric = createApplicationFabric({ hosts: [host] });
  await host.create({ name: "counter", capability: "example.counter" });
  const inspect = host.inspect.bind(host);
  host.inspect = async name => {
    const info = await inspect(name);
    inspecting.resolve();
    await finish.promise;
    return info;
  };
  try {
    const pending = assert.rejects(fabric.attach({ host: "shared", name: "counter" }, Counter), { code: "fabric-closed" });
    await inspecting.promise;
    await fabric.dispose();
    finish.resolve();
    await pending;
    assert.equal(closed, 0);
    assert.equal(await host.invoke("counter", "add", 2), 2);
    assert.equal((await host.inspect("counter")).name, "counter");
    await fabric.dispose();
    assert.equal(closed, 0);
  } finally {
    finish.resolve();
    await fabric.dispose();
    await host.dispose();
  }
  assert.equal(closed, 1);
});

test("observer close shares in-flight cleanup and remains idempotent after completion", { timeout: 2_000 }, async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let closed = 0;
  const host = createLocalApplicationHost({ id: "host", load: counterLoader({ async closed() {
    closed++;
    started.resolve();
    await finish.promise;
  } }) });
  const fabric = createApplicationFabric({ hosts: [host] });
  try {
    const service = await fabric.create({ name: "counter", contract: Counter });
    const closing = service.close();
    assert.equal(service.close(), closing);
    await started.promise;
    assert.equal(closed, 1);
    finish.resolve();
    await closing;
    assert.equal(service.close(), closing);
    await service.close();
    assert.equal(closed, 1);
    await assert.rejects(service.invoke("value", {}), /detached/);
  } finally { finish.resolve(); await fabric.dispose(); await host.dispose(); }
});

test("explicit, resource and colocated placement are deterministic and ambiguity is refused", async () => {
  let opens = 0;
  const load = counterLoader({ opened() { opens++; } });
  const left = createLocalApplicationHost({ id: "left", resources: { unique: {}, common: {} }, load });
  const right = createLocalApplicationHost({ id: "right", resources: { common: {} }, load });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  try {
    await assert.rejects(fabric.create({ name: "missing", contract: Counter }), /Choose a host/);
    await assert.rejects(fabric.create({ name: "ambiguous", contract: Counter, placement: { near: "common" } }), /2 registered owners/);
    await assert.rejects(fabric.create({ name: "wrong", contract: Counter, placement: { host: "right" }, resources: { cache: "unique" } }), /does not belong/);
    assert.equal(opens, 0);
    const near = await fabric.create({ name: "near", contract: Counter, placement: { near: "unique" } });
    const explicit = await fabric.create({ name: "explicit", contract: Counter, placement: { host: "right" } });
    const colocated = await fabric.create({ name: "colocated", contract: Counter, placement: { with: "explicit" } });
    assert.equal(near.info.host, "left");
    assert.equal(explicit.info.host, "right");
    assert.equal(colocated.info.host, "right");
    assert.equal(opens, 3);
  } finally { await fabric.dispose(); await left.dispose(); await right.dispose(); }
});

test("cross-host dependencies use async checked handles and retain their source", async () => {
  const contexts: ApplicationModuleContext[] = [];
  const left = createLocalApplicationHost({ id: "left", load: counterLoader() });
  const right = createLocalApplicationHost({ id: "right", load: counterLoader({ opened(_instance, context) { contexts.push(context); } }) });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  try {
    const count = await fabric.create({ name: "count", contract: Counter, placement: { host: "left" } });
    await fabric.create({ name: "client", contract: Counter, placement: { host: "right" }, dependencies: { count: "count" } });
    const dependency = contexts[0]?.dependencies.count;
    assert.notEqual(dependency, count.local);
    assert.ok(dependency !== null && typeof dependency === "object" && "add" in dependency && typeof dependency.add === "function");
    assert.equal(await dependency.add(7), 7);
    await assert.rejects(dependency.add("7"), /integer|number/i);
    assert.equal(await count.invoke("value", {}), 7);
    await assert.rejects(left.close("count"), /right\/client/);
    await assert.rejects(left.dispose(), /retained by other hosts/);
    await fabric.close("count", { cascade: true });
    assert.deepEqual(fabric.list(), []);
    await assert.rejects(count.invoke("value", {}), /not running/);
  } finally { await fabric.dispose(); await right.dispose(); await left.dispose(); }
});

test("cleanup follows reverse dependency order and continues after disposer failure", async () => {
  const order: string[] = [];
  let sequence = 0;
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    const number = ++sequence;
    const base = await counterLoader()(request, context);
    return { ...base, async close() { order.push(String(number)); if (number === 2) throw new Error("cleanup failed"); } };
  } });
  const fabric = createApplicationFabric({ hosts: [host] });
  await fabric.create({ name: "base", contract: Counter });
  await fabric.create({ name: "middle", contract: Counter, dependencies: { base: "base" } });
  await fabric.create({ name: "top", contract: Counter, dependencies: { middle: "middle" } });
  await assert.rejects(fabric.dispose(), /Closing the application fabric failed/);
  assert.deepEqual(order, ["3", "2", "1"]);
  await host.dispose();
});

test("failed startup releases dependency retention and its name can be retried", async () => {
  let fail = true;
  const base = counterLoader();
  const host = createLocalApplicationHost({ id: "host", load: (request, context) => {
    if (request.capability === "example.failure" && fail) throw new Error("startup failed");
    return base(request, context);
  } });
  await host.create({ name: "base", capability: "example.counter" });
  const request = { name: "retry", capability: "example.failure", dependencies: { source: { host: "host", name: "base" } } };
  await assert.rejects(host.create(request), /startup failed/);
  fail = false;
  await host.create(request);
  await host.close("retry");
  await host.close("base");
  await host.dispose();
});

test("a closed name cannot silently reopen behind an old observer", async () => {
  let closed = 0;
  const host = createLocalApplicationHost({ id: "host", load: counterLoader({ closed() { closed++; } }) });
  const fabric = createApplicationFabric({ hosts: [host] });
  const original = await fabric.create({ name: "counter", contract: Counter });
  const observer = await fabric.attach({ host: "host", name: "counter" }, Counter);
  await Promise.all([original.close(), host.close("counter"), host.close("counter")]);
  assert.equal(closed, 1);
  await assert.rejects(host.create({ name: "counter", capability: "example.counter", release: secondRelease }), /already been used/);
  await assert.rejects(observer.invoke("value", {}), /not running/);
  await fabric.dispose();
  await host.dispose();
});

test("new releases affect new instances and existing state stays pinned", async () => {
  let current = firstRelease;
  const host = createLocalApplicationHost({ id: "host", load: counterLoader({ release: () => current }) });
  const fabric = createApplicationFabric({ hosts: [host] });
  const first = await fabric.create({ name: "first", contract: Counter });
  assert.equal(await first.invoke("add", 2), 2);
  current = secondRelease;
  const second = await fabric.create({ name: "second", contract: Counter });
  assert.equal(first.info.release, firstRelease);
  assert.equal(second.info.release, secondRelease);
  assert.equal(await first.invoke("value", {}), 2);
  assert.equal(await second.invoke("value", {}), 0);
  await fabric.dispose();
  await host.dispose();
});

test("mismatched capability, contract or pinned release is disposed before startup fails", async () => {
  for (const mismatch of ["capability", "contract", "release"]) {
    let closed = 0;
    const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
      const loaded = await counterLoader({ closed() { closed++; } })(request, context);
      return {
        ...loaded,
        ...(mismatch === "capability" ? { descriptor: descriptor("example.other") } : {}),
        ...(mismatch === "contract" ? { contractVersion: 2 } : {}),
        ...(mismatch === "release" ? { release: secondRelease } : {}),
      };
    } });
    await assert.rejects(host.create({ name: "bad", capability: "example.counter", contractVersion: 1, release: firstRelease }), /incompatible|match/i);
    assert.equal(closed, 1);
    await host.dispose();
  }
});

test("invalid loader output is refused without invalidating the service", async () => {
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    const loaded = await counterLoader()(request, context);
    return { ...loaded, async invoke() { return "wrong"; } };
  } });
  await host.create({ name: "bad-output", capability: "example.counter" });
  await assert.rejects(host.invoke("bad-output", "value", {}), /integer|number/i);
  assert.equal((await host.inspect("bad-output")).name, "bad-output");
  await host.dispose();
});

test("per-call cancellation preserves the abort reason, service lifetime and later calls", async () => {
  let lifetime: AbortSignal | undefined;
  const entered = Promise.withResolvers<void>();
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    lifetime = context.signal;
    const loaded = await counterLoader()(request, context);
    return { ...loaded, invoke(verb, input, options) {
      if (input !== 10) return loaded.invoke(verb, input, options);
      entered.resolve();
      return new Promise<JsonValue>((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } };
  } });
  await host.create({ name: "counter", capability: "example.counter" });
  await assert.rejects(host.invoke("counter", "add", 10, { signal: AbortSignal.abort(null) }), error => error === null);
  const controller = new AbortController();
  const call = host.invoke("counter", "add", 10, { signal: controller.signal });
  const rejected = assert.rejects(call, error => error === null);
  await entered.promise;
  controller.abort(null);
  await rejected;
  assert.equal(lifetime?.aborted, false);
  assert.equal(await host.invoke("counter", "add", 1), 1);
  await host.dispose();
  assert.equal(lifetime?.aborted, true);
});

test("close aborts callers and drains actual work before releasing the capability", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<JsonValue>();
  let disposed = false;
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    const loaded = await counterLoader()(request, context);
    return { ...loaded, invoke() { started.resolve(); return finish.promise; }, async close() { disposed = true; } };
  } });
  await host.create({ name: "counter", capability: "example.counter" });
  const call = host.invoke("counter", "add", 1);
  const rejected = assert.rejects(call, /closing/);
  await started.promise;
  const closing = host.close("counter");
  await rejected;
  assert.equal(disposed, false);
  finish.resolve(1);
  await closing;
  assert.equal(disposed, true);
  await host.dispose();
});

test("a loader that returns after cancelled startup is still disposed", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<LoadedApplicationCapability>();
  const cleaned = Promise.withResolvers<void>();
  const host = createLocalApplicationHost({ id: "host", load: async () => { entered.resolve(); return finish.promise; } });
  const controller = new AbortController();
  const opening = host.create({ name: "counter", capability: "example.counter" }, { signal: controller.signal });
  const rejected = assert.rejects(opening, /stop startup/);
  await entered.promise;
  controller.abort(new Error("stop startup"));
  await rejected;
  finish.resolve({
    release: firstRelease, contractVersion: 1, descriptor: descriptor("example.counter"), instance: {},
    async invoke() { return 0; }, async close() { cleaned.resolve(); },
  });
  await cleaned.promise;
  await host.close("counter");
  await assert.rejects(host.inspect("counter"), /not running/);
  await host.dispose();
});

test("disposing a fabric cancels pending service adoption", async () => {
  const started = Promise.withResolvers<void>();
  const host = createLocalApplicationHost({ id: "host", load: async (_request, context) => {
    started.resolve();
    return new Promise<LoadedApplicationCapability>((_resolve, reject) => {
      context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
    });
  } });
  const fabric = createApplicationFabric({ hosts: [host] });
  const pending = fabric.create({ name: "waiting", contract: Counter });
  const rejected = assert.rejects(pending, /closing/);
  await started.promise;
  await fabric.dispose();
  await rejected;
  await host.dispose();
});

test("self dependencies and mutually pending services fail without deadlocking", async () => {
  const host = createLocalApplicationHost({ id: "host", load: counterLoader() });
  const fabric = createApplicationFabric({ hosts: [host] });
  await assert.rejects(fabric.create({ name: "self", contract: Counter, dependencies: { self: "self" } }), /cycle/);
  const left = fabric.create({ name: "left", contract: Counter, dependencies: { right: "right" } });
  const right = fabric.create({ name: "right", contract: Counter, dependencies: { left: "left" } });
  const outcomes = await Promise.allSettled([left, right]);
  assert.equal(outcomes.every(result => result.status === "rejected"), true);
  await fabric.dispose();
  await host.dispose();
});

test("explicit references participate in pending dependency and colocation cycle checks", { timeout: 2_000 }, async t => {
  let opens = 0;
  const load = counterLoader({ opened() { opens++; } });
  const left = createLocalApplicationHost({ id: "left", resources: { store: {} }, load });
  const right = createLocalApplicationHost({ id: "right", load });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  try {
    const dependencies = await Promise.allSettled([
      fabric.create({ name: "a", contract: Counter, placement: { near: "store" },
        dependencies: { b: { host: "right", name: "b" } } }, { signal: t.signal }),
      fabric.create({ name: "b", contract: Counter, placement: { host: "right" },
        dependencies: { a: { host: "left", name: "a" } } }, { signal: t.signal }),
    ]);
    assert.deepEqual(dependencies.map(result => result.status === "rejected" ? result.reason.code : "fulfilled"),
      ["dependency-cycle", "dependency-cycle"]);
    const colocation = await Promise.allSettled([
      fabric.create({ name: "a", contract: Counter, placement: { with: { host: "right", name: "b" } } }, { signal: t.signal }),
      fabric.create({ name: "b", contract: Counter, placement: { host: "right" },
        dependencies: { a: { host: "right", name: "a" } } }, { signal: t.signal }),
    ]);
    assert.deepEqual(colocation.map(result => result.status === "rejected" ? result.reason.code : "fulfilled"),
      ["dependency-cycle", "dependency-cycle"]);
    assert.equal(opens, 0);
  } finally { await fabric.dispose(); await right.dispose(); await left.dispose(); }
});

test("an explicit reference to the same name on another host is not an owned cycle", async () => {
  const contexts: ApplicationModuleContext[] = [];
  const left = createLocalApplicationHost({ id: "left", load: counterLoader({ opened(_instance, context) { contexts.push(context); } }) });
  const right = createLocalApplicationHost({ id: "right", load: counterLoader() });
  await right.create({ name: "counter", capability: "example.counter" });
  const fabric = createApplicationFabric({ hosts: [left, right] });
  try {
    const service = await fabric.create({ name: "counter", contract: Counter, placement: { host: "left" },
      dependencies: { external: { host: "right", name: "counter" } } });
    const external = contexts[0]?.dependencies.external;
    assert.ok(external !== null && typeof external === "object" && "add" in external && typeof external.add === "function");
    assert.equal(await external.add(3), 3);
    assert.equal(await service.invoke("value", {}), 0);
    await service.close();
    assert.equal(await right.invoke("counter", "value", {}), 3);
  } finally { await fabric.dispose(); await left.dispose(); await right.dispose(); }
});

test("a capability is created at most once under simultaneous requests", async () => {
  const hold = Promise.withResolvers<void>();
  let opened = 0;
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    opened++;
    await hold.promise;
    return counterLoader()(request, context);
  } });
  const pending = host.create({ name: "only", capability: "example.counter" });
  await assert.rejects(host.create({ name: "only", capability: "example.counter" }), /already been used/);
  hold.resolve();
  await pending;
  assert.equal(opened, 1);
  await host.dispose();
});

test("cancellation during a pending foreign retain releases a lease that succeeds later", async () => {
  const retaining = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const source = createLocalApplicationHost({ id: "source", load: counterLoader() });
  await source.create({ name: "counter", capability: "example.counter" });
  const peer = {
    ...source,
    async retain(name: string, owner: { host: string; name: string }) {
      retaining.resolve();
      await finish.promise;
      await source.retain(name, owner);
    },
    async release(name: string, owner: { host: string; name: string }) {
      await source.release(name, owner);
      released.resolve();
    },
  };
  const host = createLocalApplicationHost({ id: "dependent", load: counterLoader(), resolveHost: () => peer });
  const controller = new AbortController();
  const opening = host.create({ name: "client", capability: "example.counter", dependencies: { counter: { host: "source", name: "counter" } } }, { signal: controller.signal });
  const rejected = assert.rejects(opening, /cancel pending retain/);
  await retaining.promise;
  controller.abort(new Error("cancel pending retain"));
  await rejected;
  finish.resolve();
  await released.promise;
  await source.close("counter");
  await host.close("client");
  await host.dispose();
  await source.dispose();
});

test("a pending coordinator name is reserved before its host creates anything", async () => {
  const hold = Promise.withResolvers<void>();
  let opened = 0;
  const host = createLocalApplicationHost({ id: "host", load: async (request, context) => {
    opened++;
    await hold.promise;
    return counterLoader()(request, context);
  } });
  const fabric = createApplicationFabric({ hosts: [host] });
  const opening = fabric.create({ name: "counter", contract: Counter });
  await assert.rejects(fabric.create({ name: "counter", contract: Counter }), /already belongs/);
  hold.resolve();
  await opening;
  assert.equal(opened, 1);
  await fabric.dispose();
  await host.dispose();
});

test("an uncertain create is retained and disposal reconciles it without replay", async () => {
  let creates = 0, closes = 0, namedCloses = 0;
  const host = createLocalApplicationHost({ id: "host", load: counterLoader({ closed() { closes++; } }) });
  const fabric = createApplicationFabric({ hosts: [{
    ...host,
    async create(...args) {
      creates++;
      await host.create(...args);
      throw new Error("create response lost");
    },
    async close(name) { namedCloses++; await host.close(name); },
  }] });
  await assert.rejects(fabric.create({ name: "owned", contract: Counter }), /response lost/);
  await assert.rejects(fabric.create({ name: "owned", contract: Counter }), /already belongs/);
  assert.equal((await host.inspect("owned")).name, "owned");
  await fabric.dispose();
  await assert.rejects(host.inspect("owned"), /not running/);
  assert.deepEqual([creates, closes, namedCloses], [1, 1, 0]);
  await host.dispose();
});

test("a lost create may be overtaken by cleanup, which fences only its identity", async () => {
  let opens = 0;
  const host = createLocalApplicationHost({ id: "host", load: counterLoader({ opened() { opens++; } }) });
  let delayed: Parameters<typeof host.create>[0] | undefined;
  const fabric = createApplicationFabric({ hosts: [{
    ...host,
    async create(request) { delayed = request; throw new Error("create outstanding on the transport"); },
  }] });
  await assert.rejects(fabric.create({ name: "counter", contract: Counter }), /outstanding/);
  await fabric.close("counter");
  assert.ok(delayed);
  await assert.rejects(host.create(delayed), /not dispatched/);
  assert.equal(opens, 0);
  await host.create({ name: "counter", capability: Counter.id });
  assert.ok(delayed.creation);
  await host.cancelCreate!("counter", delayed.creation);
  assert.equal(await host.invoke("counter", "value", {}), 0);
  await fabric.dispose();
  await host.dispose();
});

test("an unprovable create remains unresolved when its host offers no reconciliation", async () => {
  const host = createLocalApplicationHost({ id: "host", load: counterLoader() });
  const { cancelCreate: _omitted, ...operations } = host;
  const fabric = createApplicationFabric({ hosts: [{
    ...operations,
    async create(...args) { await host.create(...args); throw new Error("create response lost"); },
  }] });
  await assert.rejects(fabric.create({ name: "owned", contract: Counter }), /response lost/);
  await assert.rejects(fabric.dispose(), error => error instanceof AggregateError &&
    error.errors[0]?.errors[0]?.message === "Ownership of host/owned is unresolved");
  assert.equal((await host.inspect("owned")).name, "owned");
  await host.dispose();
});

test("an uncertain retain is reconciled even when its reply is lost after success", async () => {
  const source = createLocalApplicationHost({ id: "source", load: counterLoader() });
  await source.create({ name: "counter", capability: "example.counter" });
  const peer = {
    ...source,
    async retain(name: string, owner: { host: string; name: string }) {
      await source.retain(name, owner);
      throw new Error("retain response lost");
    },
  };
  const host = createLocalApplicationHost({ id: "dependent", load: counterLoader(), resolveHost: () => peer });
  await assert.rejects(host.create({ name: "client", capability: "example.counter", dependencies: { source: { host: "source", name: "counter" } } }), /retain response lost/);
  await source.close("counter");
  await host.dispose();
  await source.dispose();
});

test("a failed dependency release remains owned and an idempotent close can retry it", async () => {
  let fail = true;
  let closes = 0;
  const source = createLocalApplicationHost({ id: "source", load: counterLoader() });
  await source.create({ name: "counter", capability: "example.counter" });
  const peer = {
    ...source,
    async release(name: string, owner: { host: string; name: string }) {
      if (fail) throw new Error("peer temporarily unavailable");
      await source.release(name, owner);
    },
  };
  const host = createLocalApplicationHost({ id: "dependent", load: counterLoader({ closed() { closes++; } }), resolveHost: () => peer });
  await host.create({ name: "client", capability: "example.counter", dependencies: { source: { host: "source", name: "counter" } } });
  await assert.rejects(host.close("client"), /Cleaning application service client failed/);
  await assert.rejects(host.invoke("client", "value", {}), /closing/);
  await assert.rejects(host.inspect("client"), /closing/);
  await assert.rejects(source.close("counter"), /required by/);
  await assert.rejects(host.dispose(), /Disposing application host dependent failed/);
  fail = false;
  await host.close("client");
  assert.equal(closes, 1);
  await source.close("counter");
  await host.dispose();
  await source.dispose();
});

test("cancelled late factories keep dependencies alive until their actual disposer finishes", async () => {
  const entered = Promise.withResolvers<void>();
  const factory = Promise.withResolvers<LoadedApplicationCapability>();
  const disposing = Promise.withResolvers<void>();
  const finishDispose = Promise.withResolvers<void>();
  const source = createLocalApplicationHost({ id: "source", load: counterLoader() });
  await source.create({ name: "counter", capability: "example.counter" });
  const host = createLocalApplicationHost({ id: "dependent", load: async () => { entered.resolve(); return factory.promise; }, resolveHost: () => source });
  const controller = new AbortController();
  const opening = host.create({ name: "client", capability: "example.counter", dependencies: { source: { host: "source", name: "counter" } } }, { signal: controller.signal });
  const rejected = assert.rejects(opening, /cancel late factory/);
  await entered.promise;
  controller.abort(new Error("cancel late factory"));
  await rejected;
  await assert.rejects(source.close("counter"), /required by/);
  await assert.rejects(host.create({ name: "client", capability: "example.counter" }), /already been used/);
  factory.resolve({
    release: firstRelease, contractVersion: 1, descriptor: descriptor("example.counter"), instance: {},
    async invoke() { return 0; }, async close() { disposing.resolve(); await finishDispose.promise; },
  });
  await disposing.promise;
  await assert.rejects(source.close("counter"), /required by/);
  finishDispose.resolve();
  await host.close("client");
  await source.close("counter");
  await host.dispose();
  await source.dispose();
});

test("the release loader supplies resources through the verified gate and protects its pin", async () => {
  const resource = new Map();
  const dependency = { add: (value: number) => value };
  const calls: unknown[] = [];
  const load = createApplicationLoader({
    async open(request, options) {
      calls.push(request);
      assert.equal(options?.context?.resources, context.resources);
      assert.equal(options?.context?.dependencies, context.dependencies);
      assert.equal(options?.signal, context.signal);
      assert.equal(options?.waitForCleanup, true);
      const base = await counterLoader()(request, context);
      return { ...base, [Symbol.asyncDispose]() { return base.close(); } };
    },
  });
  const context: ApplicationModuleContext = { signal: new AbortController().signal, resources: { resource }, dependencies: { dependency } };
  const request: ApplicationModuleRequest = { capability: "example.counter", release: firstRelease, contractVersion: 2 };
  await load(request, context);
  assert.deepEqual(calls, [{ capability: "example.counter", release: firstRelease, contractVersion: 2 }]);
});

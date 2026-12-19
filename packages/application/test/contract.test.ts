import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { validateAgainstSchema } from "@fabric/contract";
import {
  Boolean,
  Int,
  Null,
  Number,
  String,
  array,
  capability,
  enumeration,
  nullable,
  struct,
  unary,
} from "../src/contract.ts";
import { expose as exposeService } from "../src/expose.ts";
import { createApplicationFabric, createLocalApplicationHost } from "../src/index.ts";
import type { ApplicationModuleLoader, TypedServiceHandle } from "../src/index.ts";

const release = "a".repeat(64);

const Counter = capability("demo.counter", 1, {
  add: unary(Int, Int, "Add to the persistent counter"),
  read: unary(Null, Int, "Read the persistent counter"),
});

const Summary = capability("demo.summary", 1, {
  read: unary(Null, struct({ count: Int, release: String }), "Read through the bound counter dependency"),
});

export async function typedCounter(counter: TypedServiceHandle<typeof Counter>): Promise<number> {
  const added: number = await counter.add(4);
  const current: number = await counter.read(null);
  return added + current;
}

export async function rejectedCounter(counter: TypedServiceHandle<typeof Counter>): Promise<void> {
  // @ts-expect-error A counter addend is an integer, not a string.
  await counter.add("4");
}

export async function typedSummary(summary: TypedServiceHandle<typeof Summary>): Promise<string> {
  const view = await summary.read(null);
  const count: number = view.count;
  return `${count} ${view.release}`;
}

test("capability compiles one descriptor version and rejects schemas outside the dialect", () => {
  assert.equal(Counter.accepts({
    id: "demo.counter",
    contract: 1,
    verbs: [
      { name: "add", description: "Add to the persistent counter", input: { type: "integer" }, output: { type: "integer" } },
      { name: "read", description: "Read the persistent counter", input: { type: "object", nullable: true }, output: { type: "integer" } },
    ],
  }), true);
  assert.equal(Summary.accepts({
    id: "demo.summary",
    contract: 1,
    verbs: [{
      name: "read",
      description: "Read through the bound counter dependency",
      input: { type: "object", nullable: true },
      output: {
        type: "object",
        required: ["count", "release"],
        properties: { count: { type: "integer" }, release: { type: "string" } },
      },
    }],
  }), true);
  assert.equal(capability("demo.echo", 1, { add: unary(Int, Int) }).descriptor.verbs[0]?.description, "add");
  assert.equal(Counter.accepts(Counter.descriptor), true);
  assert.equal(Counter.accepts({ ...Counter.descriptor, verbs: [...Counter.descriptor.verbs].reverse() }), false);
  assert.equal(Counter.accepts({ id: "demo.counter", contract: 1, verbs: [] }), false);
  assert.equal(validateAgainstSchema(Null.schema, {}).ok, true);
  assert.throws(() => Null.decode({}, "invalid-input"), /null/);
  assert.deepEqual(array(nullable(Int)).decode([1, null], "invalid-output"), [1, null]);
  assert.equal(enumeration(["on", "off"]).decode("on", "invalid-output"), "on");
  assert.equal(Boolean.decode(true, "invalid-output"), true);
  assert.equal(Number.decode(1.5, "invalid-output"), 1.5);
  assert.throws(() => Int.decode(1.5, "invalid-output"), /integer/);
  assert.throws(() => enumeration(["same", "same"]), /unique/);
  assert.throws(() => nullable(nullable(Int)), /null/);
  assert.throws(() => capability("demo.counter", 0, { add: unary(Int, Int) }), /integer|at least 1/i);
  assert.throws(() => capability("demo.counter", 1, {}), /at least one verb/i);
  assert.throws(() => capability("9demo", 1, { add: unary(Int, Int) }), /capability|letter|safe/i);
  assert.throws(() => capability("demo.counter", 1, { close: unary(Int, Int) }), /reserved/);
  const raw = unary as (input: unknown, output: unknown) => unknown;
  assert.throws(() => raw({ type: "integer", minimum: 0 }, Int), /refinements|unions|open records/);
  const enumerate = enumeration as (values: readonly string[]) => unknown;
  assert.throws(() => enumerate([]), /enum/);
});

test("expose keeps the opened object and validates calls on the receiving side", async () => {
  const state = { count: 0 };
  const exposed = exposeService(Counter, ({ resources }) => {
    const found = resources?.state;
    if (found !== state) throw new Error("resource identity");
    return {
      state,
      add(amount: number) { state.count += amount; return state.count; },
      read() { return state.count; },
    };
  });
  assert.equal(exposed.descriptor, Counter.descriptor);
  const opened = await exposed.open({ resources: { state } });
  assert.equal(opened.state, state);
  const invoke: unknown = Reflect.get(opened, "invoke");
  assert.equal(typeof invoke, "function");
  if (typeof invoke !== "function") return;
  assert.equal(await invoke.call(opened, "add", 4), 4);
  assert.equal(await invoke.call(opened, "read", null), 4);
  await assert.rejects(invoke.call(opened, "add", "4"), /finite number|integer/);
  await assert.rejects(() => invoke.call(opened, "read", {}), /null/);
  // @ts-expect-error A JavaScript release can return a value outside its declared contract.
  await assert.rejects(exposeService(Counter, () => ({ add() { return "nope"; }, read() { return 0; } })).open({}).then(async bad => {
    const call: unknown = Reflect.get(bad, "invoke");
    if (typeof call !== "function") throw new Error("missing invoke");
    return call.call(bad, "add", 1);
  }), /finite number|integer/);
  // @ts-expect-error A JavaScript release can omit a declared method.
  await assert.rejects(exposeService(Counter, () => ({ add() { return 1; } })).open({}), /no read method/);
  await assert.rejects(exposeService(Counter, () => ({ add() { return 1; }, read() { return 0; }, invoke() { return 0; } })).open({}), /cannot define its own/);
});

test("expose disposes a factory object when validation or invoke installation fails", async t => {
  for (const failure of ["missing method", "existing invoke", "throwing getter", "nonextensible object"]) {
    await t.test(failure, async () => {
      let closed = 0;
      const getterError = new Error("read getter failed");
      const opened = {
        add() { return 0; },
        read() { return 0; },
        async close() { assert.equal(this, opened); closed++; },
      };
      let expected: RegExp | ((error: unknown) => boolean);
      switch (failure) {
        case "missing method":
          Reflect.deleteProperty(opened, "read");
          expected = /no read method/;
          break;
        case "existing invoke":
          Object.defineProperty(opened, "invoke", { value() { return 0; } });
          expected = /cannot define its own/;
          break;
        case "throwing getter":
          Object.defineProperty(opened, "read", { get() { throw getterError; } });
          expected = error => error === getterError;
          break;
        default:
          Object.preventExtensions(opened);
          expected = /not extensible/;
      }
      await assert.rejects(exposeService(Counter, () => opened).open({}), expected);
      assert.equal(closed, 1);
    });
  }
});

test("failed expose prefers async disposal and preserves both startup and cleanup errors", async () => {
  const startupError = new Error("read getter failed");
  const cleanupError = new Error("resource release failed");
  let disposed = 0;
  let closed = 0;
  const opened = {
    add() { return 0; },
    get read(): () => number { throw startupError; },
    async [Symbol.asyncDispose]() { assert.equal(this, opened); disposed++; throw cleanupError; },
    async close() { closed++; },
  };
  await assert.rejects(exposeService(Counter, () => opened).open({}), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [startupError, cleanupError]);
    return true;
  });
  assert.equal(disposed, 1);
  assert.equal(closed, 0);
});

function hostFor(load: ApplicationModuleLoader, resources?: Readonly<Record<string, unknown>>) {
  const host = createLocalApplicationHost({ id: "local", ...(resources === undefined ? {} : { resources }), load });
  const fabric = createApplicationFabric({ hosts: [host] });
  return { host, fabric };
}

test("schema and verb snapshots keep nested decoding in agreement with the descriptor", async () => {
  const fields = { value: Int, keep: Int };
  const entry = struct(fields);
  const input = struct({ items: array(entry) });
  const verb = unary(input, Int);
  const verbs = { add: verb };
  const contract = capability("demo.snapshot", 1, verbs);
  const original = JSON.stringify(contract.descriptor);
  assert.equal(Reflect.set(fields, "value", String), true);
  assert.equal(Reflect.set(fields, "extra", Boolean), true);
  assert.equal(Reflect.deleteProperty(fields, "keep"), true);
  assert.equal(Reflect.deleteProperty(verbs, "add"), true);
  assert.equal(Reflect.set(verb, "input", Null), false);
  assert.equal(Reflect.set(entry, "decode", () => ({})), false);
  if (entry.schema.type !== "object" || !entry.schema.properties) throw new Error("missing struct properties");
  assert.equal(Reflect.set(entry.schema.properties, "value", String.schema), false);
  assert.equal(JSON.stringify(contract.descriptor), original);
  const value = { items: [{ value: 2, keep: 5 }] };
  assert.deepEqual(input.decode(value, "invalid-input"), value);
  assert.equal(validateAgainstSchema(contract.descriptor.verbs[0]!.input, value).ok, true);

  let calls = 0;
  const exposed = exposeService(contract, () => ({
    add({ items }) { calls++; return items.reduce((sum, item) => sum + item.value + item.keep, 0); },
  }));
  const { host, fabric } = hostFor(async (_request, context) => {
    const instance = await exposed.open(context);
    const invoke: unknown = Reflect.get(instance, "invoke");
    if (typeof invoke !== "function") throw new Error("missing invoke");
    return {
      release, contractVersion: 1, descriptor: exposed.descriptor, instance,
      invoke: (name, input, options) => invoke.call(instance, name, input, options),
      async close() {},
    };
  });
  try {
    const handle = await fabric.create({ name: "snapshot", contract });
    assert.equal(await handle.add(value), 7);
    const invalid = { items: [{ value: "two", extra: true }] };
    await assert.rejects(handle.invoke("add", invalid), /keep: Field is required/);
    const opened = await exposed.open({});
    const invoke: unknown = Reflect.get(opened, "invoke");
    if (typeof invoke !== "function") throw new Error("missing invoke");
    await assert.rejects(invoke.call(opened, "add", invalid), /keep: Field is required/);
    assert.equal(calls, 1);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("typed exposed methods receive call cancellation without ending their service lifetime", async () => {
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const cleaned = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("cancel only the typed call");
  let lifetime: AbortSignal | undefined;
  let total = 0;
  let closed = 0;
  const exposed = exposeService(Counter, context => {
    lifetime = context.signal;
    return {
      async add(amount, options) {
        if (amount !== 10) return total += amount;
        const signal = options?.signal;
        entered.resolve(signal);
        if (signal === undefined) return total;
        try {
          await new Promise<never>((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        } finally { cleaned.resolve(); }
        return total;
      },
      read() { return total; },
      async close() { closed++; },
    };
  });
  const { host, fabric } = hostFor(async (_request, context) => {
    const instance = await exposed.open(context);
    const invoke: unknown = Reflect.get(instance, "invoke");
    if (typeof invoke !== "function") throw new Error("missing invoke");
    return {
      release, contractVersion: 1, descriptor: Counter.descriptor, instance,
      invoke: (verb, input, options) => invoke.call(instance, verb, input, options),
      close: () => instance.close(),
    };
  });
  try {
    const counter = await fabric.create({ name: "counter", contract: Counter });
    assert.equal(closed, 0);
    const call = counter.add(10, { signal: controller.signal }).then(
      value => ({ value, error: undefined }),
      error => ({ value: undefined, error }),
    );
    const callSignal = await entered.promise;
    assert.ok(callSignal instanceof AbortSignal);
    assert.notEqual(callSignal, lifetime);
    controller.abort(reason);
    await cleaned.promise;
    assert.equal((await call).error, reason);
    assert.equal(callSignal.reason, reason);
    assert.equal(lifetime?.aborted, false);
    assert.equal(await counter.add(3), 3);
    assert.equal(await counter.read(null), 3);
    assert.equal(closed, 0);
    await counter.close();
    assert.equal(closed, 1);
    assert.equal(lifetime?.aborted, true);
  } finally {
    controller.abort(reason);
    await fabric.dispose();
    await host.dispose();
  }
});

test("a contract handle calls typed verbs and refuses a different opened descriptor", async () => {
  const state = { count: 0, closed: 0 };
  const opened: object[] = [];
  const dependencies: unknown[] = [];
  const load: ApplicationModuleLoader = async (request, context) => {
    if (request.capability === Summary.id) {
      dependencies.push(context.dependencies.counter);
      const summary = await exposeService(Summary, () => ({
        counter: context.dependencies.counter,
        async read() {
          const counter: unknown = context.dependencies.counter;
          const read = counter !== null && typeof counter === "object" ? Reflect.get(counter, "read") : undefined;
          if (typeof read !== "function") throw new Error("counter");
          return { count: await read.call(counter, null), release: "first" };
        },
      })).open(context);
      const invoke: unknown = Reflect.get(summary, "invoke");
      if (typeof invoke !== "function") throw new Error("invoke");
      return {
        release, contractVersion: 1, descriptor: Summary.descriptor, instance: summary,
        invoke: (verb, input, options) => invoke.call(summary, verb, input, options),
        async close() {},
      };
    }
    const counter = await exposeService(Counter, () => {
      const instance = {
        state,
        add(amount: number) { state.count += amount; return state.count; },
        read() { return state.count; },
        async close() { state.closed += 1; },
      };
      opened.push(instance);
      return instance;
    }).open({ resources: context.resources });
    const invoke: unknown = Reflect.get(counter, "invoke");
    const close: unknown = Reflect.get(counter, "close");
    if (typeof invoke !== "function" || typeof close !== "function") throw new Error("abi");
    return {
      release: request.release ?? release,
      contractVersion: request.contractVersion ?? 1,
      descriptor: Counter.descriptor,
      instance: counter,
      invoke: (verb, input, options) => invoke.call(counter, verb, input, options),
      close: () => close.call(counter),
    };
  };
  const { host, fabric } = hostFor(load, { state });
  try {
    const counter = await fabric.create({
      name: "counter", contract: Counter, placement: { near: "state" }, resources: { state: "state" },
    });
    assert.equal(counter.local, opened[0]);
    assert.equal(Counter.accepts(counter.info.descriptor), true);
    assert.equal(await counter.add(3), 3);
    assert.equal(await counter.read(null), 3);
    assert.equal(await counter.invoke("add", 0), 3);
    await assert.rejects(Reflect.apply(counter.read, counter, [{}]), /null/);
    const summary = await fabric.create({
      name: "summary", contract: Summary, placement: { with: "counter" }, dependencies: { counter: "counter" },
    });
    assert.equal(summary.local !== null && typeof summary.local === "object" ? Reflect.get(summary.local, "counter") : undefined, counter.local);
    assert.equal(dependencies[0], counter.local);
    assert.deepEqual(await summary.read(null), { count: 3, release: "first" });
    const other = capability("demo.counter", 1, { add: unary(Int, Int, "Different."), read: unary(Null, Int, "Read the persistent counter") });
    await assert.rejects(fabric.attach({ host: "local", name: "counter" }, other), /does not match contract/);
    await assert.rejects(Reflect.apply(fabric.create, fabric, [{ name: "plain" }]), /built with capability\(\)/);
    await assert.rejects(Reflect.apply(fabric.attach, fabric, [{ host: "local", name: "counter" }]), /built with capability\(\)/);
    assert.equal(await counter.read(null), 3);
    assert.equal(state.closed, 0);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

test("a mismatched contract closes the instance it confirmed", async () => {
  let closed = 0;
  const load: ApplicationModuleLoader = async () => ({
    release, contractVersion: 1,
    descriptor: {
      id: "demo.counter", contract: 1,
      verbs: [{ name: "add", description: "Different.", input: { type: "integer" }, output: { type: "integer" } }],
    },
    instance: { async close() { closed += 1; } },
    async invoke() { return 0; },
    async close() { closed += 1; },
  });
  const { host, fabric } = hostFor(load);
  try {
    await assert.rejects(fabric.create({ name: "counter", contract: Counter }), /does not match contract/);
    assert.equal(closed, 1);
    await assert.rejects(host.inspect("counter"), /not running|closed/);
    assert.deepEqual(fabric.list(), []);
    const close = host.close.bind(host);
    let refuseClose = true;
    host.close = async name => {
      if (refuseClose) throw new Error("temporarily unavailable");
      return close(name);
    };
    await assert.rejects(fabric.create({ name: "retry", contract: Counter }), /startup cleanup failed/);
    assert.deepEqual(fabric.list(), []);
    await assert.rejects(fabric.create({ name: "retry", contract: Counter }), /already belongs/);
    refuseClose = false;
    await fabric.close("retry");
    assert.equal(closed, 2);
  } finally {
    await fabric.dispose();
    await host.dispose();
  }
});

import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { Writable } from "node:stream";
import test, { after } from "node:test";
import { writeOutput } from "../src/output.ts";

let fixture;
const key = "__fabricShellOutputTest";
globalThis[key] = {
  createInterface: () => fixture.input,
  discoveredWorkspace: () => fixture.session,
  discoverMembership: async () => ({
    registry: { refresh: async () => {}, owners: () => new Map() },
    client: {}, enrollment: { access: { id: "local" }, fabricName: "test" },
  }),
  providerIdentity: async () => ({ id: "local" }),
  writeOutput: (_stream, chunk, signal) => fixture.writeOutput(chunk, signal),
};
const replacements = new Map([
  ["node:readline", "createInterface"],
  ["@fabric/client/discovered-workspace", "discoveredWorkspace"],
  ["@fabric/provider/provider-identity", "providerIdentity"],
  ["./enrollment.ts", "discoverMembership"],
  ["./output.ts", "writeOutput"],
]);
const parent = new URL("../src/shell.ts", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  const name = context.parentURL === parent && replacements.get(specifier);
  return name
    ? { shortCircuit: true, url: `data:text/javascript,export const ${name} = (...args) => globalThis.${key}.${name}(...args)` }
    : next(specifier, context);
} });
after(() => { hooks.deregister(); delete globalThis[key]; });
const { shellCommand } = await import("../src/shell.ts");

class Input extends EventEmitter {
  terminal = false;
  closeCalls = 0;
  #lines;
  #keepOpen;
  #waiting;
  constructor(lines, keepOpen = false) { super(); this.#lines = [...lines]; this.#keepOpen = keepOpen; }
  [Symbol.asyncIterator]() { return this; }
  next() {
    if (this.#lines.length) return Promise.resolve({ value: this.#lines.shift(), done: false });
    if (!this.#keepOpen) return Promise.resolve({ done: true });
    this.#waiting = Promise.withResolvers();
    return this.#waiting.promise;
  }
  close() {
    this.closeCalls++;
    this.#lines.length = 0;
    this.#keepOpen = false;
    this.#waiting?.resolve({ done: true });
  }
}

function owner(path) {
  const name = path.split("/")[2];
  assert.ok(name === "a" || name === "b");
  return { name, target: { id: name } };
}

const completed = { status: "done", exitCode: 0, receipt: { kind: "process" } };
const output = { type: "output", stream: "stdout", data: new Uint8Array(16) };

test("a failed shell destination cancels every owner despite observers swallowing output errors", async t => {
  const input = new Input(["cd /workspace/a", "first &", "cd /workspace/b", "second &"], true);
  const destination = new Writable({ highWaterMark: 1, write() {} });
  const started = Promise.withResolvers(), outputs = Promise.withResolvers(), release = Promise.withResolvers();
  const signals = new Map();
  let writes = 0, observerErrors = 0;
  fixture = {
    input,
    writeOutput(chunk, signal) {
      const writing = writeOutput(destination, chunk, signal);
      if (++writes === 2) outputs.resolve();
      return writing;
    },
    session: { owner, async run(path, _command, _args, options) {
      signals.set(owner(path).name, options.signal);
      if (signals.size === 2) started.resolve();
      const aborted = Promise.withResolvers();
      const abort = () => aborted.resolve();
      options.signal.addEventListener("abort", abort, { once: true });
      try {
        await started.promise;
        // The actual peer job observer deliberately consumes callback failures.
        await options.onEvent(output).catch(() => { observerErrors++; });
        await Promise.race([aborted.promise, release.promise]);
        options.signal.throwIfAborted();
        return completed;
      } finally { options.signal.removeEventListener("abort", abort); }
    } },
  };
  const running = shellCommand([]);
  t.after(async () => { input.close(); release.resolve(); destination.destroy(); await running; });
  await outputs.promise;
  const failure = new Error("destination failed");
  destination.destroy(failure);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signals.size, 2);
  for (const signal of signals.values()) {
    assert.equal(signal.aborted, true, "every owner must receive cancellation");
    assert.equal(signal.reason, failure);
  }
  assert.ok(input.closeCalls > 0, "destination failure must stop accepting commands");
  assert.equal(await running, 1);
  assert.equal(observerErrors, 2);
});

test("cancelling a shell command waiting for drain leaves subsequent commands usable", async t => {
  const input = new Input(["cd /workspace/a", "first", "second"]);
  const destination = new Writable({ highWaterMark: 1, write() {} });
  const writing = Promise.withResolvers();
  const commands = [];
  let observerErrors = 0;
  fixture = {
    input,
    writeOutput(chunk, signal) {
      const pending = writeOutput(destination, chunk, signal);
      writing.resolve();
      return pending;
    },
    session: { owner, async run(_path, _command, args, options) {
      commands.push(args[1]);
      if (args[1] === "first") {
        await options.onEvent(output).catch(() => { observerErrors++; });
        options.signal.throwIfAborted();
      } else {
        assert.equal(options.signal.aborted, false);
        assert.equal(input.closeCalls, 0);
      }
      return completed;
    } },
  };
  const running = shellCommand([]);
  t.after(async () => { input.emit("SIGINT"); input.close(); destination.destroy(); await running; });
  await writing.promise;
  input.emit("SIGINT");
  assert.equal(await running, 0);
  assert.deepEqual(commands, ["first", "second"]);
  assert.equal(observerErrors, 1);
});

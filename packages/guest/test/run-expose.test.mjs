import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { after } from "node:test";

let execute;
const key = "__fabricRunExposeTest";
globalThis[key] = (...args) => execute(...args);
const parent = new URL("../src/exposes/run.ts", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === parent && specifier === "./machine.ts"
    ? { shortCircuit: true, url: `data:text/javascript,export const run = (...args) => globalThis.${key}(...args)` }
    : next(specifier, context);
} });
after(() => { hooks.deregister(); delete globalThis[key]; });
const { open } = await import("../src/exposes/run.ts");

const result = { exitCode: 0, signal: null, stdout: "ok", stderr: "" };

test("cancelling one built-in run invocation stops its guest and keeps the service available", async () => {
  const lifetime = new AbortController(), call = new AbortController();
  const started = Promise.withResolvers();
  const reason = new Error("cancel one invocation");
  let calls = 0;
  execute = async (_command, _args, { signal }) => {
    calls++;
    if (calls > 1) { signal.throwIfAborted(); return result; }
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const service = open({ readAsset: async () => new Uint8Array(), signal: lifetime.signal });
  const running = service.invoke("run", { command: "work" }, { signal: call.signal });
  await started.promise;
  call.abort(reason);
  await assert.rejects(running, error => error === reason);
  assert.equal(lifetime.signal.aborted, false);
  assert.deepEqual(await service.invoke("run", { command: "next" }), result);
});

test("an invocation cancelled during asset loading never boots a late guest", async () => {
  const asset = Promise.withResolvers(), reading = Promise.withResolvers();
  const call = new AbortController(), reason = new Error("cancel asset wait");
  let calls = 0;
  execute = () => { calls++; return result; };
  const service = open({ readAsset: () => { reading.resolve(); return asset.promise; }, signal: new AbortController().signal });
  const running = service.invoke("run", { command: "work" }, { signal: call.signal });
  await reading.promise;
  call.abort(reason);
  await assert.rejects(running, error => error === reason);
  asset.resolve(new Uint8Array());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
});

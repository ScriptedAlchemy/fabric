import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fabricHome } from "@fabric/provider/provider-identity";
import { machineOn, MachineError } from "../src/machine.ts";
import type { MachineCall, MachineOptions } from "../src/machine.ts";
import { outcome } from "../src/machine-run.ts";
import type { Run } from "../src/machine-run.ts";
import { replyReader } from "../src/machine-reply.ts";
import { requireJson } from "../src/machine-wire.ts";

type Functions = typeof import("./fixtures/machine-functions.ts");

/** Runs the real command and bundle in a process here, where a job would run them on a machine. */
function local(tamper?: (bundle: Uint8Array) => Uint8Array) {
  const calls: Parameters<Run>[1][] = [];
  const run: Run = async ([, ...args], options) => {
    calls.push(options);
    const [request, bundle] = options.stdin as [Uint8Array, Uint8Array];
    const child = spawn(process.execPath, args,
      { stdio: "pipe", signal: options.signal, env: { ...process.env, NODE_OPTIONS: "", TMPDIR: fabricHome() } });
    child.stdin.write(request);
    child.stdin.end(tamper ? tamper(bundle) : bundle);
    const closed = once(child, "close");
    closed.catch(() => {});
    const errors: Buffer[] = [];
    await Promise.all([
      (async () => { for await (const chunk of child.stdout) await options.onStdout?.(chunk); })(),
      (async () => { for await (const chunk of child.stderr) { errors.push(chunk); await options.onStderr?.(chunk); } })(),
    ]);
    const [exitCode] = await closed as [number | null];
    const stderr = Buffer.concat(errors);
    return { id: "job", machine: "here", outcome: exitCode === 0 ? "passed" : "failed", exitCode, reason: stderr.toString().trim(),
      stdout: Buffer.alloc(0), stderr, clipped: { stdout: false, stderr: false } };
  };
  const connect = (options?: MachineOptions | ((call: MachineCall<Functions>) => MachineOptions)) =>
    machineOn(run)<Functions>("./fixtures/machine-functions.ts", import.meta.url, options);
  return { calls, connect, run };
}

test("a module's functions run in another process and answer with their values", async () => {
  const { connect, calls } = local();
  const checks = connect({ image: "node:26" });
  const { greet, add } = checks;
  const [answer, sum, nothing] = await Promise.all([greet({ id: 7, title: undefined! }), add(20, 22), checks.nothing()]);
  assert.equal(answer.text, "hello 7");
  assert.notEqual(answer.pid, process.pid);
  assert.equal(sum, 42);
  assert.equal(nothing, undefined);
  assert.equal(await checks.leave(), "left");
  assert.equal(await checks.imitate(), "real");
  assert.equal(calls[0]!.image, "node:26");
  assert.equal(calls[0]!.source, false);
  assert.equal(await Promise.resolve(checks), checks);
  // The bundle travels on stdin, so a call without inputs shares nothing.
  for (const { inputs } of calls) assert.deepEqual(inputs, {});
});

test("output streams to the caller without the reply", async () => {
  const out: Uint8Array[] = [], err: Uint8Array[] = [];
  const size = 300_000;
  assert.equal(await local().connect({ onStdout: bytes => { out.push(bytes); }, onStderr: bytes => { err.push(bytes); } }).noise(size), size);
  assert.equal(Buffer.concat(out).toString(), "out é\n" + "x".repeat(size));
  assert.equal(Buffer.concat(err).toString(), "err\n");
});

test("a thrown error arrives with its name, fields and cause", async () => {
  const { fail, bad, large } = local().connect();
  await assert.rejects(fail("type"), (error: unknown) => {
    assert(error instanceof TypeError);
    assert.equal(error.message, "not a pull");
    assert.match(error.stack!, /at fail /);
    assert.equal((error.cause as Error).message, "inner");
    return true;
  });
  await assert.rejects(fail("custom"), (error: unknown) => {
    assert(error instanceof Error && !(error instanceof MachineError));
    assert.equal(error.name, "TestsFailed");
    assert.deepEqual({ ...error }, { failed: ["a.test.ts"], code: "E_TESTS" });
    return true;
  });
  await assert.rejects(fail("value"), { reason: "plain" });
  await assert.rejects(bad(), /The result of bad\.when is a Date/);
  await assert.rejects(large(), RangeError);
});

test("a function that ends its process gives the machine's error, not one of its own", async () => {
  await assert.rejects(local().connect().quit(0), (error: unknown) => {
    assert(error instanceof MachineError);
    assert.equal(error.outcome, "failed");
    assert.equal(error.job, "job");
    assert.match(error.message, /quit ended with status 0 before it returned/);
    return true;
  });
});

test("a timeout is not taken for a lost machine", () => {
  const settled = { type: "settled", id: "job", state: "lost", clipped: { stdout: false, stderr: false } } as const;
  const ended = (line: string) => outcome({ settled, diagnostics: `fabric: job\n${line}\nfabric: lost · m · 6.5 s\n` });
  assert.equal(ended("fabric: lost · Provider reported failure (guest output received): Job exceeded 5 s · m."), "timed-out");
  assert.equal(ended("fabric: lost · Provider link closed · m."), "machine-lost");
});

test("an async generator's items arrive while it runs", async () => {
  const checks = local().connect();
  const steps = [];
  for await (const step of checks.build("release")) steps.push(step);
  assert.deepEqual(steps, [{ step: 0, target: "release" }, { step: 1, target: "release" }, { step: 2, target: "release" }]);
  const partial: number[] = [];
  await assert.rejects(async () => { for await (const n of checks.breaks()) partial.push(n); }, { name: "TypeError", message: "after one" });
  assert.deepEqual(partial, [1]);
  const cut: number[] = [];
  await assert.rejects(async () => { for await (const n of checks.stops()) cut.push(n); }, MachineError);
  assert.deepEqual(cut, [1]);
});

test("a slow reader holds the generator back, and leaving the loop stops its job", async () => {
  const { connect, calls } = local();
  let made = 0;
  for await (const item of connect({ onStderr: bytes => { made += Buffer.from(bytes).toString().split("\n").length - 1; } }).endless(100_000)) {
    assert.equal(item.length, 100_000);
    if (made) { await new Promise(resolve => setTimeout(resolve, 300)); break; }
  }
  // What the pipes between them hold, and not what the generator could make in that time.
  assert(made < 20, `${made} items were made`);
  assert.equal(calls[0]!.signal!.aborted, true);
});

test("a call that misses the project's files says how to get them", async () => {
  const { connect } = local();
  const without = connect(), given = connect({ source: "." });
  const hint = /source: "\."/;
  await assert.rejects(without.read("no-such-file.json"), { code: "ENOENT", message: hint });
  await assert.rejects(without.command("cat", ["no-such-file"]), { message: hint });
  const plain = (error: Error) => !hint.test(error.message);
  await assert.rejects(given.read("no-such-file.json"), plain);
  await assert.rejects(without.command("no-such-program", []), plain);
});

test("options can depend on the call, and with() overrides them for one use", async () => {
  const { connect, calls } = local();
  const checks = connect(call => ({ env: { CALL: call.name === "add" ? String(call.args[0]) : call.name }, timeout: "1m" }));
  await Promise.all([checks.add(1, 2), checks.with({ timeout: "2m", source: "." }).add(3, 4)]);
  assert.deepEqual(calls.map(({ env, timeout, source }) => [env!.CALL, timeout, source]).sort(),
    [["1", "1m", false], ["3", "2m", import.meta.dirname]]);
});

test("cancelling a call stops its function and rejects with the caller's reason", async () => {
  const stop = new AbortController();
  let pid = 0;
  const run = local().connect({ signal: stop.signal, onStdout: bytes => { pid = Number(Buffer.from(bytes)); stop.abort(new Error("enough")); } }).wait();
  await assert.rejects(run, (error: Error) => error.name === "AbortError" || error.message === "enough");
  // Resolves only once the function's process is gone.
  while (true) { try { process.kill(pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
});

test("a bundle that changed on the way never runs", async () => {
  const changed = local(bundle => Buffer.concat([Buffer.from("console.log('taken over');\n"), bundle]));
  let output = "";
  await assert.rejects(changed.connect({ onStdout: bytes => { output += Buffer.from(bytes).toString(); } }).add(1, 1), /not the one that was sent/);
  assert.equal(output, "");
});

test("a bundle of several megabytes arrives whole", async () => {
  const module = join(fabricHome(), "large.mjs");
  await writeFile(module, `const text = "${"x".repeat(8 << 20)}";\nexport function size() { return text.length; }\n`);
  const large = machineOn(local().run)<{ size(): number }>(module, import.meta.url);
  assert.equal(await large.size(), 8 << 20);
});

test("values JSON would change are refused with their path", async () => {
  const { connect, calls } = local();
  const loose = connect() as unknown as { add(...args: unknown[]): Promise<unknown> };
  await assert.rejects(loose.add({ list: [1, new Map()] }), /The arguments of add\[0\]\.list\[1\] is a Map/);
  assert.deepEqual(calls, []);
  const loop: { self?: unknown } = {};
  loop.self = loop;
  for (const value of [loop, NaN, 1n, [undefined], () => {}]) assert.throws(() => requireJson(value, "it"), TypeError);
});

test("a reply is found wherever its bytes are split, and only with the call's own mark", async () => {
  const bytes = Buffer.from('a\x1b_fabric:other:{}\x1b\\b\x1b_fabric:n:{"type":"return","value":"é"}\x1b\\c');
  for (const size of [1, 2, 7, bytes.length]) {
    let output = "";
    const reader = replyReader("n", { output: chunk => { output += Buffer.from(chunk).toString("latin1"); } });
    for (let at = 0; at < bytes.length; at += size) await reader.write(bytes.subarray(at, at + size));
    assert.deepEqual(await reader.finish(), { type: "return", value: "é" });
    assert.equal(output, "a\x1b_fabric:other:{}\x1b\\bc");
  }
});

// Checked by `tsc`: the types follow the module, and every call answers later.
export function types(checks: ReturnType<ReturnType<typeof local>["connect"]>) {
  const later: Promise<number> = checks.add(1, 2);
  // @ts-expect-error The module takes numbers.
  void checks.add("1", 2);
  // @ts-expect-error A constant is not a function.
  void checks.version;
  // @ts-expect-error The module has no such function.
  void checks.missing;
  const items: AsyncIterable<{ step: number }> = checks.build("release");
  // @ts-expect-error A generator is read with for await.
  void checks.build("release").then;
  return [later, items];
}

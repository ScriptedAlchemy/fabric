import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import type { SpanRunOptions } from "@fabric/client/span-run";
import { parseApplicationHostResponseJson } from "@fabric/contract/application";
import { capability, Int, Null, runWithHostCalls, stream, String as Text, unary, type HostCallOptions } from "../src/index.ts";

const contract = capability("test.tools", 1, {
  build: unary(Int, Text), sign: unary(Null, Text), log: stream(Null, Text),
});
type Grants = HostCallOptions<typeof contract>["calls"];
const grant = { build: (value: number) => String(value + 1) };
const call = { schema: 1, id: "1", operation: "invoke", name: contract.id, verb: "build", input: 4 };
const line = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

function guest(script: (send: (bytes: Buffer) => void, read: () => Promise<unknown>) => Promise<void>) {
  return {
    async run(_file: string, _args: readonly string[], options: SpanRunOptions) {
      const input = options.stdin;
      assert.ok(input && typeof input !== "string" && Symbol.asyncIterator in input);
      const replies = input[Symbol.asyncIterator]();
      await script(bytes => options.onStdout!(bytes), async () => {
        const next = await replies.next();
        if (next.done) return undefined;
        const response = parseApplicationHostResponseJson(Buffer.from(next.value).toString());
        assert.ok(response.ok);
        return response.value;
      });
      return { exitCode: 0, stderr: "guest diagnostics" };
    },
  };
}

test("the owner grants individual typed verbs before the guest starts", async () => {
  const calls: Grants = { build: value => String(value + 1) };
  const runner = guest(async (send, read) => {
    await Promise.resolve();
    for (const byte of line(call)) send(Buffer.of(byte));
    assert.deepEqual(await read(), { schema: 1, id: "1", ok: true, result: "5" });
    send(line({ ...call, id: "2", verb: "sign", input: null }));
    assert.deepEqual(await read(), failure("2"));
  });
  const running = runWithHostCalls(runner, "guest", [], { contract, calls, maxCalls: 2 });
  Object.assign(calls, { build: () => "changed", sign: () => "signed" });
  assert.equal((await running).stderr, "guest diagnostics");
});

function failure(id: string) {
  return { schema: 1, id, ok: false, error: { name: "Error", message: "Host call failed" } };
}

test("ungranted and invalid calls have no side effects, and failures never disclose host data", async () => {
  let invoked = 0;
  const runner = guest(async (send, read) => {
    const requests = [{ name: "other" }, { verb: "constructor" }, { input: "4" }, { input: 1 }, { input: 2 }, { input: 3 }];
    for (const [index, request] of requests.entries()) {
      const id = String(index + 1);
      send(line({ ...call, ...request, id }));
      assert.deepEqual(await read(), failure(id));
    }
  });
  await runWithHostCalls(runner, "guest", [], { contract, maxCalls: 6, calls: {
    // @ts-expect-error A JavaScript handler can return a value of the wrong type.
    build(value) {
      invoked++;
      if (value === 1) throw new Error("private path");
      if (value === 2) return 42;
      return "x".repeat(65536);
    },
  } });
  assert.equal(invoked, 3);
});

test("a malformed, incomplete, non-invoke or oversized frame cannot dispatch", async () => {
  for (const frame of [
    line({ schema: 1, id: "1", operation: "shutdown" }), line({ ...call, provider: "another" }),
    Buffer.from('{"id":"1",' + JSON.stringify(call).slice(1) + "\n"), Buffer.of(255, 10),
    line(call).subarray(0, -1), Buffer.alloc(65537, 32), line({ ...call, id: "2" }),
  ]) {
    let invoked = false;
    await assert.rejects(runWithHostCalls(guest(async send => send(frame)), "guest", [], {
      contract, calls: { build() { invoked = true; return ""; } },
    }), { code: "guest-protocol" });
    assert.equal(invoked, false);
  }
});

test("a repeated id, a concurrent call and a spent grant cannot run another build", async () => {
  for (const mode of ["duplicate", "concurrent", "spent"]) {
    let invoked = 0;
    await assert.rejects(runWithHostCalls(guest(async (send, read) => {
      send(line(call));
      if (mode !== "concurrent") await read();
      send(line({ ...call, id: mode === "duplicate" ? "1" : "2" }));
    }), "guest", [], {
      contract, calls: { build: () => String(++invoked) }, ...(mode !== "spent" && { maxCalls: 2 }),
    }), { code: "guest-protocol" });
    assert.equal(invoked, 1);
  }
});

test("a command deadline, cancellation and guest loss abort the handler and discard late replies", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["timeout", "cancel", "loss"]) {
    const stop = new AbortController();
    const late = Promise.withResolvers<string>();
    let callSignal: AbortSignal | undefined;
    const runner = guest(async (send, read) => {
      send(line(call));
      if (mode === "loss") throw new Error("lost guest");
      if (mode === "timeout") t.mock.timers.tick(50);
      else stop.abort(new Error("cancelled"));
      assert.equal(await read(), undefined);
    });
    await assert.rejects(runWithHostCalls(runner, "guest", [], {
      contract, signal: stop.signal, timeoutMs: 50,
      calls: { build(_value, { signal }) { callSignal = signal; return late.promise; } },
    }), mode === "loss" ? /lost guest/ : mode === "timeout" ? /deadline/ : /cancelled/);
    assert.equal(callSignal?.aborted, true);
    late.resolve("discard");
  }
});

test("empty, undeclared and streaming grants fail before running the command", async () => {
  const runner = guest(async () => assert.fail("unexpected launch"));
  for (const calls of [{}, { other: grant.build }, { log: grant.build }]) {
    await assert.rejects(runWithHostCalls(runner, "guest", [], { contract, calls: calls as Grants }), TypeError);
  }
});

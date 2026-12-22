import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeProviderUpdate, parseProviderUpdateReply, parseProviderUpdateRequest } from "@fabric/contract/update";
import { quietCommand, quietState } from "../src/quiet.ts";
import { control } from "./support/fleet-update-boundaries.mjs";

const boundaries = new URL("./support/fleet-update-boundaries.mjs", import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
  const provider = ["./managed-install.ts", "./service.ts", "./update.ts", "node:child_process", "node:fs/promises", "@fabric/provider/provider-identity"];
  const client = ["./enrollment.ts", "@fabric/peer", "@fabric/provider/provider-identity", "node:timers/promises"];
  if ((context.parentURL?.endsWith("/cli/src/provider-update.ts") && provider.includes(specifier)) ||
      (context.parentURL?.endsWith("/cli/src/fleet-update.ts") && client.includes(specifier))) {
    return { url: boundaries, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { providerUpdates } = await import("../src/provider-update.ts");
const { fleetCommand } = await import("../src/fleet-update.ts");
hooks.deregister();

const commit = "b".repeat(40);
const self = `SHA256:${"a".repeat(64)}`;
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "fabric-update-"));
  const previous = process.env.FABRIC_HOME;
  process.env.FABRIC_HOME = home;
  t.after(async () => {
    process.env.FABRIC_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
  t.mock.method(console, "log", () => {});
  Object.assign(control, { self, stage: Promise.withResolvers(), done: Promise.withResolvers(), handoffs: 0,
    atHandoff: undefined, beforeWrite: undefined, afterWrite: undefined });
  const host = { home, self, signal: new AbortController().signal };
  const provider = await providerUpdates(host);
  const id = randomUUID();
  async function send(kind, requestId = id) {
    const request = kind === "start" ? { kind, id, commit, drainMs: 1_800_000 } : { kind, id: requestId };
    const { body } = await provider.reply(self, encodeProviderUpdate(request));
    const reply = parseProviderUpdateReply(body);
    assert.ok(reply.ok);
    return reply.value;
  }
  async function run() {
    assert.equal((await send("start")).state.phase, "staging");
    control.stage.resolve();
    return control.done.promise;
  }
  return { home, host, provider, send, run };
}

test("an update never pauses its provider and leaves a manual pause alone", async t => {
  const { home, run } = await fixture(t);
  let atHandoff = "unset";
  control.atHandoff = () => { atHandoff = quietState(home); };
  assert.match((await run()).why, /fixture stopped at helper launch/);
  assert.equal(control.handoffs, 1);
  assert.equal(atHandoff, undefined);
  await quietCommand(["2h"]);
  assert.equal(await readFile(join(home, "quiet-until"), "utf8"), "2030-01-01T02:00:00.000Z");
});

for (const when of ["beforeWrite", "afterWrite"]) {
  test(`cancellation during swapping persistence prevents helper launch (${when})`, async t => {
    const { home, run, send } = await fixture(t);
    let reply;
    control[when] = async (_file, state) => {
      if (state?.phase === "swapping") reply = await send("cancel");
    };
    const terminal = await run();
    assert.equal(reply.state.phase, "staging");
    assert.equal(terminal.phase, "cancelled");
    assert.equal(control.handoffs, 0);
    assert.equal(quietState(home), undefined);
  });
}

test("a different update ID cannot cancel the swap", async t => {
  const { run, send } = await fixture(t);
  let reply;
  control.beforeWrite = async (_file, state) => {
    if (state?.phase === "swapping") reply = await send("cancel", randomUUID());
  };
  assert.match((await run()).why, /fixture stopped at helper launch/);
  assert.match(reply.refused, /No update/);
  assert.equal(control.handoffs, 1);
});

test("a cancellation after helper handoff is refused", async t => {
  const { run, send } = await fixture(t);
  let reply;
  control.beforeWrite = async (_file, state) => {
    if (state?.phase === "failed") reply = await send("cancel");
  };
  assert.match((await run()).why, /fixture stopped at helper launch/);
  assert.match(reply.refused, /swapping/);
  assert.equal(control.handoffs, 1);
});

for (const scenario of ["already cancelled", "lost response", "acknowledged", "retry"]) {
  test(`fleet update start with ${scenario}`, async t => {
    const { provider } = await fixture(t);
    const controller = new AbortController();
    if (scenario === "already cancelled") controller.abort();
    const calls = [];
    let output = "";
    t.mock.method(process.stdout, "write", text => { output += text; return true; });
    control.exchange = async ({ body }) => {
      const request = parseProviderUpdateRequest(body).value;
      calls.push(request);
      const reply = await provider.reply(self, body);
      if (calls.length === 1 && scenario !== "acknowledged") throw new Error("lost start reply");
      if (request.kind === "cancel" || calls.length === 2) control.stage.resolve();
      return reply.body;
    };
    control.poll = async () => {
      if (calls.length === 1 && scenario !== "retry") controller.abort();
      else if (calls.length > 1) await control.done.promise;
    };
    const code = await fleetCommand(["update", commit], controller.signal);
    assert.equal(code, scenario === "retry" ? 1 : 130);
    const kinds = calls.map(call => call.kind);
    if (scenario === "already cancelled") {
      assert.deepEqual(kinds, []);
      assert.match(output, /member  skipped/);
      return;
    }
    assert.equal(new Set(calls.map(call => call.id)).size, 1);
    if (scenario === "retry") {
      assert.deepEqual(kinds, ["start", "start", "status"]);
      assert.match(output, /fixture stopped at helper launch/);
      assert.equal(control.handoffs, 1);
    } else {
      assert.deepEqual(kinds, ["start", "cancel", "cancel"]);
      assert.match(output, /member  cancelled/);
      assert.equal(control.handoffs, 0);
    }
  });
}

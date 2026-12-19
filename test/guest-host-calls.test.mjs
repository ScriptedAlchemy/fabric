import "./private-home.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { runWithHostCalls } from "@fabric/application";
import { parseApplicationHostResponseJson } from "@fabric/contract/application";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { connectServices } from "../packages/cli/src/sdk.ts";
import { openSpan } from "../packages/cli/src/span-open.ts";
import { Counter } from "../packages/cli/test/support/service-host.mjs";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

test("an isolated Linux guest calls one granted verb on another enrolled provider", {
  skip: unixSocketUnavailable || needsFederationBuild,
}, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  const { home } = fleet;
  const previous = process.env.FABRIC_SERVICE_TEST_CALLER;
  t.after(() => {
    if (previous === undefined) delete process.env.FABRIC_SERVICE_TEST_CALLER;
    else process.env.FABRIC_SERVICE_TEST_CALLER = previous;
  });
  process.env.FABRIC_SERVICE_TEST_CALLER = (await providerIdentity(home)).id;
  await fleet.join("fleet-2", ["--application-host", join(import.meta.dirname, "../packages/cli/test/support/service-host.mjs")]);
  await using owner = await connectServices("fleet-2", "counters", { home });
  const counter = await owner.create({ name: "visits", contract: Counter, release: "b".repeat(64), resources: { state: "state" } });
  await using guest = await openSpan({ home, providers: ["fleet-1"], backend: "wasm", network: "isolated", signal: t.signal });
  const command = `printf '%s\\n' '{"schema":1,"id":"1","operation":"invoke","name":"test.counter","verb":"add","input":7}'
IFS= read -r reply
printf '%s\\n' "$reply" >&2`;
  const result = await runWithHostCalls(guest, "/bin/sh", ["-ec", command], {
    contract: Counter, calls: { add: counter.add }, signal: t.signal,
  });
  assert.equal(result.exitCode, 0, result.error ?? result.stderr);
  assert.equal(result.processes[0].provider.name, "fleet-1");
  assert.equal(owner.provider.name, "fleet-2");
  assert.deepEqual(parseApplicationHostResponseJson(result.stderr.trim()).value, { schema: 1, id: "1", ok: true, result: 7 });
  const ordinary = await guest.run("/bin/sh", ["-c", command]);
  assert.match(ordinary.stdout, /"verb":"add"/);
  assert.equal(await counter.read(null), 7);
  assert.equal((await guest.close()).error, undefined);
});

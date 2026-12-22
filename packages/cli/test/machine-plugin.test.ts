import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createInstance } from "@module-federation/runtime";
import { machineOn } from "../src/machine.ts";
import { fabricPlugin } from "../src/machine-plugin.ts";
import type { Run } from "../src/machine-run.ts";

type Functions = typeof import("./fixtures/machine-functions.ts");

test("a federation host loads a machine's functions as remote modules", async () => {
  const calls: unknown[] = [];
  const run: Run = async (_command, options) => {
    calls.push(JSON.parse(Buffer.from(options.stdin[0]!).toString()));
    return { outcome: "refused", reason: "no machine here", exitCode: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), clipped: { stdout: false, stderr: false } };
  };
  const checks = machineOn(run)<Functions>("./fixtures/machine-functions.ts", import.meta.url);
  const host = createInstance({ name: "host", remotes: [{ name: "checks", entry: "fabric:checks" }], plugins: [fabricPlugin({ checks })] });
  const add = await host.loadRemote<(a: number, b: number) => Promise<number>>("checks/add");
  await assert.rejects(add!(1, 2), /no machine here/);
  const whole = await host.loadRemote<typeof checks>("checks");
  await assert.rejects(whole!.add(3, 4), /no machine here/);
  assert.deepEqual(calls.map(call => (call as { name: string; args: number[] }).args), [[1, 2], [3, 4]]);
});

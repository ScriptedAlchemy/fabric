import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/run.ts";

test("local commands preserve names, empty values and equals signs in environment records", async () => {
  const environments: unknown[] = [];
  let stopped = 0;
  const boot: Parameters<typeof runCommand>[0] = async () => ({
    async exec(_command, _args, { env }) {
      environments.push(env);
      return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null };
    },
    async spawn(_command, _args, { env }) {
      environments.push(env);
      return {
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start(controller) { controller.close(); } }),
        stderr: new ReadableStream({ start(controller) { controller.close(); } }),
        ended: Promise.resolve({ type: "exit", code: 0 } as const), async close() {},
      };
    },
    async stop() { stopped++; },
  });
  const env = { TOKEN: "a=b=c", EMPTY: "" };
  await runCommand(boot, "local", "env", [], { env });
  assert.deepEqual(environments, [undefined, env]);
  assert.equal(stopped, 1);
});

test("a guest refuses an environment array before booting", async () => {
  let booted = 0;
  const boot: Parameters<typeof runCommand>[0] = async () => {
    booted++;
    throw new Error("invalid environment reached boot");
  };
  await assert.rejects(Reflect.apply(runCommand, undefined, [boot, "local", "env", [], { env: ["TOKEN=value"] }]),
    /environment variables as a record of strings/);
  assert.equal(booted, 0);
});

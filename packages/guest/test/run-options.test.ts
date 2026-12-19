import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/run.ts";
import type { BootOptions } from "../src/boot-options.ts";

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

test("local commands pass isolated and direct network modes to boot", async () => {
  for (const network of [undefined, "isolated", "direct"] as const) {
    const bootOptions: BootOptions[] = [];
    const boot: Parameters<typeof runCommand>[0] = async options => {
      bootOptions.push(options);
      return {
        async exec() { return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null }; },
        async spawn() {
          return {
            stdin: new WritableStream(),
            stdout: new ReadableStream({ start(controller) { controller.close(); } }),
            stderr: new ReadableStream({ start(controller) { controller.close(); } }),
            ended: Promise.resolve({ type: "exit", code: 0 } as const), async close() {},
          };
        },
        async stop() {},
      };
    };
    await runCommand(boot, "local", "true", [], { ...(network !== undefined && { network }) });
    assert.equal(bootOptions.length, 1);
    const options = bootOptions[0];
    assert.ok(options);
    if (network === "direct") {
      assert.deepEqual(options.net, { kind: "net", backend: { kind: "direct" }, hostLoopback: false });
    } else {
      assert.equal("net" in options, false);
    }
  }
});

test("a guest refuses an invalid network mode before emitting boot or booting", async () => {
  for (const network of ["typo", "", "DIRECT", null, 42, true, {}, ["direct"]]) {
    let booted = 0;
    const events: unknown[] = [];
    const boot: Parameters<typeof runCommand>[0] = async () => {
      booted++;
      throw new Error("invalid network reached boot");
    };
    await assert.rejects(
      Reflect.apply(runCommand, undefined, [boot, "local", "true", [], { network, onEvent: (event: unknown) => events.push(event) }]),
      (error: unknown) => error instanceof TypeError && /network must be "isolated" or "direct"/.test(error.message),
    );
    assert.equal(booted, 0, `network ${String(network)} reached boot`);
    assert.deepEqual(events, [], `network ${String(network)} emitted an event`);
  }
});

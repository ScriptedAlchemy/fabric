import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/run.ts";

test("local commands preserve names, empty values and equals signs in environment arrays", async () => {
  const environments: unknown[] = [];
  let stopped = 0;
  const boot: Parameters<typeof runCommand>[0] = async () => ({
    async exec(_command, _args, { env }) {
      environments.push(env);
      return { stdout: "0\nMemTotal: 1024 kB\n", stderr: "", exitCode: 0, signal: null };
    },
    async stop() { stopped++; },
  });
  await runCommand(boot, "local", "env", [], { env: ["TOKEN=a=b=c", "EMPTY=", "DUP=first", "DUP=last"] });
  assert.deepEqual(environments, [undefined, { TOKEN: "a=b=c", EMPTY: "", DUP: "last" }]);
  assert.equal(stopped, 1);
});

test("malformed environment array entries are rejected before booting a guest", async () => {
  let booted = 0;
  const boot: Parameters<typeof runCommand>[0] = async () => {
    booted++;
    throw new Error("invalid environment reached boot");
  };
  for (const entry of ["MISSING_VALUE", "=missing-name", ""]) {
    await assert.rejects(runCommand(boot, "local", "env", [], { env: [entry] }), /environment entries must be NAME=value/);
  }
  assert.equal(booted, 0);
});

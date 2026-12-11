import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const harness = fileURLToPath(new URL("../scripts/measure-span/fanout/measure-two-member-driver.mjs", import.meta.url));

test("two-member fan-out retains diagnostics but rejects failed or missing driver outcomes", async t => {
  const root = await mkdtemp(join(tmpdir(), "fanout-harness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const driver = join(root, "scripts/measure-span/fanout/dist/fanout-driver");
  const cli = join(root, "packages/cli/dist/cli/main.mjs");
  await Promise.all([bin, dirname(driver), dirname(cli)].map(path => mkdir(path, { recursive: true })));
  await writeFile(driver, "");
  await writeFile(join(bin, "ssh"), `#!/bin/sh
case \"$*\" in
  *'bash -s') cat >/dev/null; printf 'ready\\n'; exec sleep 900;;
esac
`, { mode: 0o755 });
  await writeFile(cli, `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [verb, ...args] = process.argv.slice(2);
if (verb === 'up' || verb === 'share') {
  if (verb === 'share') writeFileSync(join(process.env.FABRIC_HOME, 'share'), args[0]);
  console.log(verb === 'up' ? 'Fabric fixture at https://localhost' : 'Exporting fixture');
  setInterval(() => {}, 900_000);
} else if (verb === 'invite') {
  writeFileSync(args[1], 'invite');
} else {
  const trial = process.env.FANOUT_FIXTURE;
  const directory = readFileSync(join(process.env.FABRIC_HOME, 'share'), 'utf8');
  const report = () => ({ spawns: 1, failures: [], spawnTimesMs: [{ id: 'p0', status: 0 }], fanoutMs: 1 });
  const origin = report(), peer = report();
  if (trial === 'status') origin.spawnTimesMs[0].status = 7;
  if (trial === 'signal') peer.spawnTimesMs[0] = { id: 'p0', signal: 9 };
  if (trial === 'error') peer.spawnTimesMs[0] = { id: 'p0', error: 'start rejected' };
  if (trial === 'missing') peer.spawnTimesMs = [];
  if (trial === 'member') peer.failures.push('member: exit status 3');
  writeFileSync(join(directory, 'measure-span', 'driver-origin-fixture-1.json'), JSON.stringify(origin));
  writeFileSync(join(directory, 'measure-span', 'driver-peer-fixture-1.json'), JSON.stringify(peer));
  if (trial === 'cli') process.exitCode = 2;
}
`);
  for (const [trial, error] of [["success"], ["status", /origin driver/], ["signal", /peer driver/], ["error", /peer driver/],
    ["missing", /missing child outcomes/], ["member", /member: exit status 3/], ["cli", /Span CLI exit: 2/]]) {
    const result = await exec(process.execPath, [harness, "--build", root, "--peer-build", root, "--peer-ssh", "configured-peer",
      "--out", join(root, trial), "--label", "fixture", "--round", "1", "--variant", "fixture", "--starters", "1",
      "--acer-listen", "localhost", "--peer-listen", "localhost", "--home", join(root, "home"), "--agent", driver, "--n", "1"],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FANOUT_FIXTURE: trial } }).catch(e => e);
    assert.equal(result.code ?? 0, error ? 1 : 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const payload = JSON.parse(await readFile(join(root, trial, "two-member-fixture-1.json"), "utf8"));
    assert.equal(summary.code, error ? 1 : 0);
    assert.equal(payload.code, summary.code);
    if (error) {
      assert.match(payload.errors.join("\n"), error);
      assert.ok(!("wallMs" in summary));
    }
    await assert.rejects(stat(payload.scratch), { code: "ENOENT" });
  }
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseHostProbe } from "../scripts/measure-span/fanout/host-probe.mjs";

const exec = promisify(execFile);
const harness = fileURLToPath(new URL("../scripts/measure-span/fanout/measure-two-member-driver.mjs", import.meta.url));
const fields = {
  host: "fixture", kernel: "7.0.0-test", arch: "aarch64", pageSize: "4096", thp: "always [madvise] never",
  load: "0.00 0.00 0.00 1/10 100", bootId: "00000000-0000-0000-0000-000000000001", onlineCpus: "20",
  image: "a".repeat(64), initramfs: "b".repeat(64), manifest: "c".repeat(64),
};
const probeOutput = Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join("");

test("host probe rejects extra, duplicated, missing and malformed fields", () => {
  assert.deepEqual(parseHostProbe(probeOutput), fields);
  for (const extra of ["BASH_EXECUTION_STRING=set\n", "irrelevant\n", "host=again\n", "\n"]) {
    assert.throws(() => parseHostProbe(probeOutput + extra), /malformed, duplicate, or unexpected/);
  }
  assert.throws(() => parseHostProbe(probeOutput.replace(/^pageSize=.*\n/m, "")), /missing pageSize/);
  assert.throws(() => parseHostProbe(probeOutput.replace(/^image=.*/m, "image=not-a-hash")), /malformed/);
});

test("the corrected historical fan-out record preserves evidence without probe shell state", async () => {
  const reports = new URL("../demos/cluster/results/", import.meta.url);
  const load = name => readFile(new URL(`span-fanout-two-host-2026-12-11${name}.json`, reports), "utf8").then(JSON.parse);
  const [original, corrected] = await Promise.all([load(""), load("-corrected")]);
  assert.match(corrected.scope, /shell variables/);
  assert.equal(corrected.kernelSha256, original.kernelImage.ImageSha256);
  for (const run of original.runs) {
    for (const sample of [run.hostLoadBefore, run.hostLoadAfter]) {
      assert.equal(sample.gx.BASH_EXECUTION_STRING, "set");
      assert.equal(Object.keys(sample.gx).length - Object.keys(fields).length, 66);
      for (const [side, host] of [["acer", original.hosts.acer], ["gx", original.hosts.gx10]]) {
        const values = Object.fromEntries(Object.keys(fields).map(field => [field, sample[side][field]]));
        assert.equal(values.host, host.name);
        sample[side] = values;
      }
    }
  }
  assert.deepEqual(corrected.runs, original.runs);
  assert.deepEqual(corrected.aggregates, original.aggregates);
});

test("two-member fan-out retains diagnostics but rejects failed or missing driver outcomes", async t => {
  const root = await mkdtemp(join(tmpdir(), "fanout-harness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const driver = join(root, "scripts/measure-span/fanout/dist/fanout-driver");
  const cli = join(root, "packages/cli/dist/cli/main.mjs");
  await Promise.all([bin, dirname(driver), dirname(cli)].map(path => mkdir(path, { recursive: true })));
  await writeFile(driver, "");
  await writeFile(join(root, "probe"), probeOutput);
  await writeFile(join(bin, "bash"), "#!/bin/sh\ncat >/dev/null\ncat \"$FANOUT_PROBE\"\n", { mode: 0o755 });
  await writeFile(join(bin, "ssh"), `#!/bin/sh
printf '%s\\n' "$@" > "$FANOUT_PROBE.args"
case "$FANOUT_FIXTURE" in
  bad-probe) cat >/dev/null; cat "$FANOUT_PROBE"; printf 'BASH_EXECUTION_STRING=set\\n';;
  *)
    script=$(cat)
    case "$script" in
      *"printf 'host=';"*) printf '%s\\n' "$script" > "$FANOUT_PROBE.stdin"; cat "$FANOUT_PROBE";;
      *) printf 'ready\\n'; exec sleep 900;;
    esac;;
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
    ["missing", /missing child outcomes/], ["member", /member: exit status 3/], ["cli", /Span CLI exit: 2/],
    ["bad-probe", /malformed, duplicate, or unexpected/]]) {
    const result = await exec(process.execPath, [harness, "--build", root, "--peer-build", root, "--peer-ssh", "configured-peer",
      "--out", join(root, trial), "--label", "fixture", "--round", "1", "--variant", "fixture", "--starters", "1",
      "--acer-listen", "localhost", "--peer-listen", "localhost", "--home", join(root, "home"), "--agent", driver, "--n", "1"],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FANOUT_FIXTURE: trial, FANOUT_PROBE: join(root, "probe") } }).catch(e => e);
    assert.equal(result.code ?? 0, error ? 1 : 0, result.stderr);
    if (trial === "bad-probe") {
      assert.match(result.stderr, error);
      assert.doesNotMatch(result.stderr, /BASH_EXECUTION_STRING/);
      await assert.rejects(stat(join(root, trial, "two-member-fixture-1.json")), { code: "ENOENT" });
      continue;
    }
    const summary = JSON.parse(result.stdout);
    const payload = JSON.parse(await readFile(join(root, trial, "two-member-fixture-1.json"), "utf8"));
    assert.equal(summary.code, error ? 1 : 0);
    assert.equal(payload.code, summary.code);
    assert.deepEqual(payload.hostLoadBefore.gx, fields);
    if (error) {
      assert.match(payload.errors.join("\n"), error);
      assert.ok(!("wallMs" in summary));
    }
    await assert.rejects(stat(payload.scratch), { code: "ENOENT" });
  }
  assert.equal(await readFile(join(root, "probe.args"), "utf8"), "-o\nIdentityAgent=none\n-o\nBatchMode=yes\n--\nconfigured-peer\nbash -s\n");
  const script = await readFile(join(root, "probe.stdin"), "utf8");
  assert.match(script, /^set -euo pipefail\n/);
  assert.deepEqual([...script.matchAll(/^printf '(\w+)=';/gm)].map(match => match[1]), Object.keys(fields));
  assert.match(script, new RegExp(`${root}/build/native-vm/arm64'/manifest\\.json`));
});

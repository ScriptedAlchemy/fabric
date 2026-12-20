import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fixtureInvite, peerStagingFixture } from "./peer-staging-fixture.mjs";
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
  const { root, build, home, peerBuild, bin, env, checkCleanup } = await peerStagingFixture(t, "measure-two-member", `
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [verb, ...args] = process.argv.slice(2);
if (verb === 'up' || verb === 'share') {
  if (verb === 'share') {
    const mode = statSync(join(args[0], '..')).mode & 0o777;
    writeFileSync(process.env.FIXTURE_LOG + '.share', JSON.stringify({ directory: args[0], mode, ambient: readdirSync(process.env.TMPDIR) }));
    writeFileSync(join(process.env.FABRIC_HOME, 'share'), args[0]);
  }
  process.on('SIGTERM', () => {
    if (verb === 'share') statSync(args[0]);
    process.exit(0);
  });
  console.log(verb === 'up' ? 'Fabric fixture at https://localhost' : 'Exporting fixture');
  setInterval(() => {}, 900_000);
} else if (verb === 'invite') {
  writeFileSync(args[1], ${JSON.stringify(fixtureInvite)}, { mode: 0o600 });
} else {
  const trial = process.env.FIXTURE_TRIAL;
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
  else settle({ members: ['origin', 'peer'].map(name => ({ provider: { name } })) });
}
`);
  const driver = join(build, "scripts/measure-span/fanout/dist/fanout-driver");
  await mkdir(dirname(driver), { recursive: true });
  await writeFile(driver, "");
  await writeFile(join(root, "probe"), probeOutput);
  const { stdout: bash } = await exec("bash", ["-c", 'printf %s "$BASH"']);
  await writeFile(join(bin, "bash"), `#!/bin/sh
if [ "$1" != -s ]; then exec "$FIXTURE_BASH" "$@"; fi
cat >/dev/null
cat "$FIXTURE_PROBE"
`, { mode: 0o755 });
  const invoke = (trial, extra) => exec(process.execPath, [harness, "--build", build, "--peer-build", peerBuild,
    "--peer-ssh", "configured-peer", "--peer-node", join(bin, "peer-node"), "--out", join(root, trial), "--label", "fixture", "--round", "1", "--variant", "fixture",
    "--starters", "1", "--origin-listen", "localhost", "--peer-listen", "localhost", "--home", home, "--agent", driver, "--n", "1"],
    { env: env(trial, { FIXTURE_BASH: bash, ...extra }) }).catch(error => error);
  for (const [trial, error] of [["success"], ["status", /origin driver/], ["signal", /peer driver/], ["error", /peer driver/],
    ["missing", /missing child outcomes/], ["member", /member: exit status 3/], ["cli", /Span CLI exit: 2/],
    ["bad-probe", /malformed, duplicate, or unexpected/]]) {
    const result = await invoke(trial);
    assert.equal(result.code ?? 0, error ? 1 : 0, result.stderr);
    if (trial === "bad-probe") {
      assert.match(result.stderr, error);
      assert.doesNotMatch(result.stderr, /BASH_EXECUTION_STRING/);
      await assert.rejects(stat(join(root, trial, "two-member-fixture-1.json")), { code: "ENOENT" });
      assert.deepEqual(await readdir(join(home, "staging", "measure-two-member")), [],
        "a run that fails before any provider starts removes its directory");
      continue;
    }
    const summary = JSON.parse(result.stdout);
    const payload = JSON.parse(await readFile(join(root, trial, "two-member-fixture-1.json"), "utf8"));
    assert.equal(summary.code, error ? 1 : 0);
    assert.equal(payload.code, summary.code);
    if (!error) assert.deepEqual(summary.receiptHosts, ["origin", "peer"]);
    assert.deepEqual(payload.hostLoadBefore.peer, fields);
    assert.equal(dirname(payload.scratch), join(home, "staging", "measure-two-member"), "the share is staged under the caller's home");
    assert.equal((await lstat(dirname(payload.scratch))).mode & 0o777, 0o700);
    const live = JSON.parse(await readFile(join(root, trial + ".share"), "utf8"));
    assert.deepEqual(live, { directory: join(payload.scratch, "share"), mode: 0o700, ambient: [] });
    await checkCleanup(trial);
    if (error) {
      assert.match(payload.errors.join("\n"), error);
      assert.ok(!("wallMs" in summary));
    }
    await assert.rejects(stat(payload.scratch), { code: "ENOENT" });
  }
  assert.deepEqual(await readdir(join(home, "staging", "measure-two-member")), []);
  assert.equal(await readFile(join(root, "success.probe-args"), "utf8"), "-o\nIdentityAgent=none\n-o\nBatchMode=yes\n--\nconfigured-peer\nbash -s\n");
  const script = await readFile(join(root, "success.probe-stdin"), "utf8");
  assert.match(script, /^set -euo pipefail\n/);
  assert.deepEqual([...script.matchAll(/^printf '(\w+)=';/gm)].map(match => match[1]), Object.keys(fields));
  assert.ok(script.includes("s build/build/native-vm/arm64'/manifest.json"));
  for (const [trial, diagnostic, joined] of [
    ["setup-failure", /fixture invite decode failed/, false],
    ["join-failure", /fixture join refused/, true],
  ]) {
    const result = await invoke(trial);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
    await checkCleanup(trial, { joined, stopped: false });
  }
  if (process.platform === "linux") {
    const result = await invoke("peer-refusal", { FIXTURE_PEER_HOME: "/proc" });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /cannot stage files in \/proc\/staging\/measure-two-member/);
    await checkCleanup("peer-refusal", { joined: false });
  }
});

test("two-member fan-out refuses a home that nothing shows reaches a disk, and starts nothing",
  { skip: process.platform !== "linux" && "needs Linux /proc" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "fanout-refusal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const cli = join(root, "packages/cli/dist/cli/main.mjs");
  const started = join(root, "started");
  await Promise.all([bin, dirname(cli)].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(bin, "ssh"), `#!/bin/sh\necho ssh >> ${started}\n`, { mode: 0o755 });
  await writeFile(cli, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(started)}, "cli\\n");\n`);
  const result = await exec(process.execPath, [harness, "--build", root, "--peer-build", root, "--peer-ssh", "configured-peer",
    "--out", join(root, "out"), "--label", "fixture", "--round", "1", "--variant", "fixture", "--starters", "1",
    "--origin-listen", "localhost", "--peer-listen", "localhost", "--home", "/proc", "--agent", join(root, "agent"), "--n", "1"],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).catch(error => error);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Fabric cannot stage files in \/proc\/staging\/measure-two-member: .*\/proc is on a filesystem of type 0x9fa0, which is not a known disk filesystem\. Set FABRIC_HOME to a directory on a local disk\./);
  await assert.rejects(stat(join(root, "out")), { code: "ENOENT" });
  await assert.rejects(stat(started), { code: "ENOENT" }, "neither the peer command nor the CLI ran");
});

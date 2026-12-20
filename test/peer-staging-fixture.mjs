import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ambientTmpdir } from "./ambient-tmpdir.mjs";

export const fixtureInvite = "private fixture invite\n";
export const cliPath = "packages/cli/dist/cli/main.mjs";

export async function peerStagingFixture(t, label, callerCli) {
  const root = await mkdtemp(join(await realpath(tmpdir()), label + "-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ambient = await ambientTmpdir(t, label + "-ambient-");
  const peerAmbient = await mkdtemp(join(ambient, "peer-"));
  const callerAmbient = await mkdtemp(join(ambient, "caller-"));
  const build = join(root, "caller build");
  const peerBuild = join(root, "peer's build");
  const home = join(root, "caller home");
  const peerHome = join(root, "peer's login home");
  const bin = join(root, "bin");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  await Promise.all([bin, home, peerHome, dirname(join(build, cliPath)), dirname(join(peerBuild, cliPath)),
    join(peerHome, "fabric-hw/node/bin"), join(peerBuild, "packages/provider")].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  await Promise.all(["provider", "cli"].map(name => symlink(join(repo, "packages", name, "src"), join(peerBuild, "packages", name, "src"))));
  await symlink(process.execPath, join(peerHome, "fabric-hw/node/bin/node"));
  await symlink(join(peerHome, "fabric-hw/node/bin/node"), join(bin, "peer-node"));
  await writeFile(join(build, cliPath), `
import { randomUUID as jobId } from "node:crypto";
import { readFileSync as readJob, writeFileSync as writeJob } from "node:fs";
import { join as jobPath } from "node:path";
if (process.argv[2] === "inspect") {
  if (process.argv[4] !== "--json") throw new Error("expected inspect JOB --json");
  process.stdout.write(readJob(jobPath(process.env.FABRIC_HOME, process.argv[3])));
  process.exit(0);
}
function settle(receipt) {
  const id = jobId();
  const fd = process.argv.indexOf("--record-fd");
  if (fd < 0) throw new Error("expected a record descriptor");
  const result = { id, state: "succeeded", exitCode: 0 };
  writeJob(jobPath(process.env.FABRIC_HOME, id), JSON.stringify({ ...result, receipt }));
  const lines = [{ type: "registered", id }, { type: "settled", ...result, clipped: { stdout: false, stderr: false } }];
  writeJob(Number(process.argv[fd + 1]), lines.map(line => JSON.stringify(line)).join("\\n") + "\\n");
}
` + callerCli);
  await writeFile(join(peerBuild, cliPath), `
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const [verb, ...args] = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
assert.equal(verb, "join");
const { FABRIC_HOME: home, TMPDIR, FIXTURE_LOG: log, FIXTURE_TRIAL: trial } = process.env;
const invitePath = value("--invite-file");
const invite = readFileSync(invitePath, "utf8");
mkdirSync(home, { recursive: true, mode: 0o700 });
assert.equal(invite, ${JSON.stringify(fixtureInvite)});
const mode = path => statSync(path).mode & 0o777;
const scratch = dirname(invitePath);
writeFileSync(log + ".peer", JSON.stringify({ cwd: process.cwd(), home, scratch, name: value("--name"),
  imageDir: process.env.FABRIC_NATIVE_IMAGE_DIR, inviteMode: mode(invitePath), scratchMode: mode(scratch),
  parentMode: mode(dirname(scratch)), homeMode: mode(home), ambient: readdirSync(TMPDIR) }));
if (trial === "join-failure") {
  console.error("fixture join refused");
  process.exit(7);
}
process.on("SIGTERM", () => {
  assert.equal(readFileSync(invitePath, "utf8"), invite);
  writeFileSync(log + ".peer-stopped", "invite still present at shutdown");
  process.exit(0);
});
console.log("Fabric fixture at https://10.0.0.2:1");
setInterval(() => {}, 30_000);
`);
  await writeFile(join(bin, "ssh"), `#!/bin/bash
set -eu
command="\${!#}"
if [[ "$command" == 'bash -s' ]]; then
  script=$(cat)
  if [[ "$script" == *"printf 'host=';"* ]]; then
    printf '%s\n' "$@" > "$FIXTURE_LOG.probe-args"
    printf '%s\n' "$script" > "$FIXTURE_LOG.probe-stdin"
    cat "$FIXTURE_PROBE"
    if [[ "$FIXTURE_TRIAL" == bad-probe ]]; then echo BASH_EXECUTION_STRING=set; fi
    exit 0
  fi
  command="$script"
elif [[ "$command" != 'bash -c '* ]]; then
  exec cat "$FIXTURE_PROBE"
fi
printf '%s' "$command" > "$FIXTURE_LOG.join-command"
export HOME="$FIXTURE_PEER_LOGIN" FABRIC_HOME="$FIXTURE_PEER_HOME" TMPDIR="$FIXTURE_PEER_TMP"
cd "$HOME"
exec /bin/bash -c "$command"
`, { mode: 0o755 });
  await writeFile(join(bin, "base64"), `#!/bin/sh
if [ "$FIXTURE_TRIAL" = setup-failure ]; then
  echo 'fixture invite decode failed' >&2
  exit 6
fi
exec /usr/bin/base64 ${process.platform === "darwin" ? "-D" : "-d"}
`, { mode: 0o755 });

  const env = (trial, extra = {}) => ({
    ...process.env, FABRIC_HOME: home, TMPDIR: callerAmbient, PATH: bin + ":" + process.env.PATH,
    FIXTURE_TRIAL: trial, FIXTURE_LOG: join(root, trial), FIXTURE_PROBE: join(root, "probe"),
    FIXTURE_PEER_LOGIN: peerHome, FIXTURE_PEER_HOME: join(peerHome, ".fabric"), FIXTURE_PEER_TMP: peerAmbient,
    ...extra,
  });
  async function checkCleanup(trial, { joined = true, stopped = joined } = {}) {
    const log = join(root, trial);
    const staged = join(peerHome, ".fabric", "staging", label);
    const command = await readFile(log + ".join-command", "utf8");
    assert.ok(!command.includes(fixtureInvite.trim()));
    assert.ok(!command.includes(Buffer.from(fixtureInvite).toString("base64")));
    if (joined) {
      const peer = JSON.parse(await readFile(log + ".peer", "utf8"));
      assert.equal(peer.cwd, peerBuild);
      assert.equal(dirname(peer.scratch), staged);
      assert.equal(dirname(peer.home), peer.scratch);
      assert.equal(peer.inviteMode, 0o600);
      assert.equal(peer.scratchMode, 0o700);
      assert.equal(peer.parentMode, 0o700);
      assert.equal(peer.homeMode, 0o700);
      assert.deepEqual(peer.ambient, []);
      assert.equal(resolve(peer.cwd, peer.imageDir), join(peerBuild, "build/native-vm/arm64"));
    } else {
      await assert.rejects(readFile(log + ".peer"), { code: "ENOENT" });
    }
    if (stopped) assert.equal(await readFile(log + ".peer-stopped", "utf8"), "invite still present at shutdown");
    const contents = path => readdir(path).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
    assert.deepEqual(await contents(staged), []);
    assert.deepEqual(await contents(join(home, "staging", label)), []);
    assert.deepEqual(await readdir(callerAmbient), []);
    assert.deepEqual(await readdir(peerAmbient), []);
  }
  return { root, build, peerBuild, home, bin, env, checkCleanup };
}

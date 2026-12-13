import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [verb, plan, imageOption, image, outOption, out, deadlineOption, deadline, jsonOption] = process.argv.slice(2);
assert.deepEqual([verb, imageOption, image, outOption, deadlineOption, deadline, jsonOption],
  ["groups", "--image", "fixture", "--out", "--deadline", "30m", "--json"]);
const { groups: [group] } = JSON.parse(readFileSync(plan));
assert.equal(group.id, "t3code");
const guest = join(dirname(plan), "guest");
const stage = join(out, "t3code");
const create = (path, contents, mode) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
};

// Map the private guest paths to a temporary tree on the Node test host.
const bind = path => path === "/out" ? stage : guest + path;
const repo = bind("/opt/t3.git");
for (const name of ["apps/first", "apps/second"]) create(join(repo, name, "package.json"), "{}\n");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q");
git("add", ".");
git("-c", "user.name=T3 fixture", "-c", "user.email=t3@example.invalid", "-c", "core.hooksPath=/dev/null",
  "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
const head = git("rev-parse", "HEAD").trim();
const trial = process.env.T3_TRIAL;
const online = ["ipv4-egress", "ipv6-egress"].includes(trial);
const initialHosts = "127.0.0.1 localhost\n::1 localhost\n";
create(bind("/etc/hosts"), initialHosts + (trial === "ipv6-egress" ? "127.0.0.1 localhost.\n" : ""));
create(bind("/proc/sys/kernel/random/boot_id"), "fixture-boot\n");
create(bind("/proc/uptime"), "10.00 0.00\n");
create(bind("/sys/class/virtio-ports/vport1p1/name"), trial === "non-guest" ? "other.control\n" : "fabric.control\n");
const attached = online || trial === "other-interface" || trial === "down-interface";
create(bind("/sys/class/net/lo/operstate"), "unknown\n");
if (attached) create(bind("/sys/class/net/eth0/operstate"), trial === "down-interface" ? "down\n" : "up\n");
create(bind("/proc/net/route"), "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n" +
  (["ipv4-egress", "down-interface"].includes(trial) ? "eth0 00000000 0202000A 0003 0 0 0 00000000 0 0 0\n" : ""));
const zero = "0".repeat(32);
create(bind("/proc/net/ipv6_route"), trial === "ipv6-egress"
  ? `${zero} 00 ${zero} 00 fe800000000000000000000000000001 00000100 00000000 00000000 00000003 eth0\n`
  : `${zero} 00 ${zero} 00 ${zero} ffffffff 00000000 00000000 00200200 lo\n`);
create(bind("/root/.cache/ms-playwright/pinned-shell"), "fixture browser\n");
if (trial !== "restore-failure") {
  create(bind("/opt/dependencies/pinned-dependency"), "fixture dependency\n");
  execFileSync("tar", ["-cf", bind("/opt/t3-deps.tar"), "-C", bind("/opt/dependencies"), "pinned-dependency"]);
}
mkdirSync(stage, { recursive: true, mode: 0o700 });
mkdirSync(bind("/work"));
mkdirSync(bind("/tmp"));

// Linux credential changes are represented by a scoped identity in the host fixture.
// Git, tar, Bash, and artifact publication through the guest wrapper run for real.
const bin = bind("/opt/t3-pm/node_modules/.bin");
const commands = String.raw`#!/bin/sh
set -eu
case "\${0##*/}" in
  id)
    if [ "\${1:-}" = -u ]; then echo "\${T3_UID:-0}"; else echo "uid=\${T3_UID:-0}"; fi
    ;;
  chown)
    test "$1 $2 $3 $4 $5" = "-Rh 1000:1000 $T3_GUEST/work/home $T3_GUEST/work/tmp $T3_GUEST/work/t3code"
    touch "$T3_GUEST/checkout-owned"
    ;;
  setpriv)
    test "$1 $2 $3 $4 $5" = '--reuid 1000 --regid 1000 --clear-groups'
    test -f "$T3_GUEST/checkout-owned"
    shift 5
    export T3_UID=1000
    exec "$@"
    ;;
  git)
    if [ "$1" = clone ]; then test "\${T3_UID:-0}" = 0; fi
    "$T3_GIT" "$@"
    if [ "$1" = clone ]; then printf '11.00 0.00\n' > "$T3_GUEST/proc/uptime"; fi
    ;;
  tar)
    test "\${T3_UID:-0}" = 1000 || { echo 'restore attempted as root'; exit 31; }
    "$T3_TAR" "$@" || exit 19
    printf '14.00 0.00\n' > "$T3_GUEST/proc/uptime"
    ;;
  pnpm)
    test "$#:$1" = 1:test
    test "$T3_UID" = 1000
    test "\${npm_config_offline-unset}" = "$T3_EXPECT_NPM_OFFLINE"
    test "$HOME:$TMPDIR" = "$T3_GUEST/work/home:$T3_GUEST/work/tmp"
    test -d "$TMPDIR"
    test "$(cat "$HOME/.cache/ms-playwright/pinned-shell")" = 'fixture browser'
    test "$(cat "$T3_GUEST/work/t3code/pinned-dependency")" = 'fixture dependency'
    grep -Fxq '127.0.0.1 localhost.' "$T3_GUEST/etc/hosts"
    printf '16.00 0.00\n' > "$T3_GUEST/proc/uptime"
    echo "ran pnpm test in \${PWD##*/}"
    if [ "$T3_TRIAL" = failed-root ] || [ "\${PWD##*/}" = first ]; then exit 23; fi
    ;;
esac
`.replaceAll("\\${", "${");
create(join(bin, "fixture-command"), commands, 0o755);
for (const name of ["id", "chown", "setpriv", "git", "tar", "pnpm"]) symlinkSync("fixture-command", join(bin, name));
const executable = name => execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
const [shell, flag, script, ...args] = group.command;
const isolated = script.replace(/\/(?:etc\/hosts|sys\/class\/(?:net|virtio-ports)|tmp\/job\.log|opt|proc|work|out|root)\b/g, bind)
  .replace("1aeee2d73bea54fbc15c2e31d7f5b6cb47174e5d", head);
execFileSync(shell, [flag, isolated, ...args], { env: {
  PATH: `${bin}:${process.env.PATH}`, T3_GUEST: guest, T3_TRIAL: trial,
  T3_UID: trial === "non-root" ? "1000" : "0", T3_EXPECT_NPM_OFFLINE: online ? "unset" : "true",
  ...(online && { npm_config_offline: "true" }),
  T3_GIT: executable("git"), T3_TAR: executable("tar"),
} });
assert.deepEqual(group.outputs.map(({ path }) => path).sort(), ["boot", "clone", "end", "log", "start", "tests"]);
utimesSync(join(stage, "start"), 10, 10);
utimesSync(join(stage, "end"), 16, 16);
console.log(JSON.stringify({ published: true, elapsedMs: 1, groups: [{ id: group.id, outcome: { receipt: {
  provider: { name: group.provider }, backend: { kind: "native-vm" }, placement: { onlineCpus: group.cpus },
} } }] }));

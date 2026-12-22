import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mainModule as bin } from "../src/build-dir.ts";

const missing = mkdtempSync(join(tmpdir(), "fabric-cli-empty-"));
const hostArchitecture = process.arch === "x64" ? "amd64" : process.arch;
const foreignArchitecture = hostArchitecture === "arm64" ? "amd64" : "arm64";
test.after(() => rmSync(missing, { recursive: true }));
const isolated = { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing };

function call(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: isolated,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("the workspace bin uses the CLI bundle and default help is concise onboarding", () => {
  assert.equal(realpathSync(fileURLToPath(new URL("../../../node_modules/.bin/fabric", import.meta.url))), realpathSync(bin));
  for (const args of [[], ["--help"], ["help"]]) {
    const result = call(...args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /fabric run --no-project uname -sm/);
    assert.match(result.stdout, /fabric run --dry-run COMMAND/);
    assert.match(result.stdout, /fabric run COMMAND/);
    assert.match(result.stdout, /fabric run COMMAND\s+mount this directory read-write at \/workspace/);
    assert.match(result.stdout, /fabric run --preset fleet COMMAND.*private copy/);
    assert.match(result.stdout, /fabric up +start a provider in this terminal/);
    assert.match(result.stdout, /fabric doctor/);
    assert.match(result.stdout, /fabric init --name alpha/);
    assert.match(result.stdout, /fabric add beta --name beta/);
    assert.match(result.stdout, /fabric env exec dev -- COMMAND/);
    assert.match(result.stdout, /first exec starts/i);
    assert.match(result.stdout, /fabric logs last/);
    assert.match(result.stdout, /fabric explain last/);
    assert.match(result.stdout, /fabric help COMMAND/);
    assert.match(result.stdout, /fabric help all/);
    assert.doesNotMatch(result.stdout, /fabric bench local\|portable/);
    assert.doesNotMatch(result.stdout, /fabric service install/);
  }
});

test("fabric help COMMAND matches COMMAND --help and help all keeps the full reference", () => {
  const result = call("help", "run");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, call("run", "--help").stdout);
  assert.match(result.stdout, /65,536 UTF-16 code units per argument/);
  assert.match(result.stdout, /--stdin -- wc -c/);
  const all = call("help", "all");
  assert.equal(all.status, 0);
  assert.equal(all.stderr, "");
  assert.match(all.stdout, /fabric run .* \[-- COMMAND/);
  assert.match(all.stdout, /fabric doctor/);
  assert.match(all.stdout, /fabric open/);
  assert.match(all.stdout, /fabric share DIR/);
  assert.match(all.stdout, /fabric bench local\|portable/);
  assert.match(all.stdout, /fabric bench mount \[--across\]/);
  assert.match(all.stdout, /fabric up /);
  assert.match(all.stdout, /fabric service install/);
  assert.match(all.stdout, /fabric explain JOB\|last/);
  assert.match(all.stdout, /fabric logs JOB\|last/);
  assert.match(all.stdout, /fabric run COMMAND mounts this project/);
  assert.match(all.stdout, /Networking defaults to isolated/);
  for (const args of [["help", "typo"], ["help", "all", "extra"], ["help", "__proto__"], ["constructor", "-h"], ["typo"]]) {
    const error = call(...args);
    assert.equal(error.status, 2);
    assert.match(error.stderr, /fabric help all/);
  }
});

test("a batch line beginning with a brace explains the JSON interpretation", () => {
  const file = join(missing, "brace-job.txt");
  writeFileSync(file, "{ uname -sm; }\n");
  const result = call("batch", file);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Batch line 1 .*Lines starting with "\{" are parsed as JSON jobs/);
});

test("each subcommand's help prints only its own usage and notes", () => {
  for (const [args, notes] of [
    [["run", "--help"], [/^local prefers a native VM/m, /^Run reports go to stderr/m, /^--root starts the guest in the root filesystem/m,
      /--root needs a native VM in the local or fleet preset/, /a local native VM run is\nstopped after one hour/,
      /^--platform linux\/ARCH selects the image's platform/m, /^--mount EXPORT@SNAPSHOT:/m]],
    [["run", "--preset", "fleet", "-h"], [/^fleet picks a ready enrolled provider/m]],
    [["span", "--help"], [/^  fabric span .* --max-resources/m, /^--max-resources sizes each guest/m]],
    [["on", "--help"], [/--project DIR sends a private copy/, /--live to edit the original/, /--output PATH/]],
    [["batch", "--help"], [/^Batch files accept/m, /--json emits job records/]],
    [["groups", "--help"], [/plan command in its own native fleet guest/, /paths relative to \/out/, /--workspace DIR/, /--json emits one report/]],
    [["doctor", "-h"], [/optional dependencies/, /--preset portable --no-project/]],
    [["init", "--help"], [/signed release/, /FABRIC_HOME\/service/, /fabric up/]],
    [["add", "--help"], [/trusted SSH alias/, /same release/, /fabric status/]],
    [["update", "--help"], [/40-character commit SHA/, /signed preview/, /global npm CLI/]],
    [["fleet", "--help"], [/--providers beta,gamma/, /one at a time/, /beside the old one/, /rolls back/]],
    [["open", "-h"], [/^fabric open serves/m, /--no-browser/]],
    [["share", "--help"], [/^fabric share exports DIR/m, /^--mode is rw/m, /--snapshot publishes a read-only copy/,
      /Keep the source unchanged until the snapshot ID is printed/, /--ttl sets how long each job has to bind a mount/]],
    [["unshare", "--help"], [/or fabric unshare\.$/m]],
    [["shell", "--help"], []],
    [["bench"], [/^fabric bench exits 0/m]],
    [["bench", "--help"], [/^fabric bench fleet compares/m]],
    [["bench", "mount", "--help"], [/fabric bench mount compares/, /--across runs it on the enrolled providers/]],
    [["service", "--help"], [/^fabric service install records/m, /systemctl --user enable --now/, /launchctl bootstrap gui\//, /loginctl enable-linger/, /--invite-file/]],
    ...["up", "invite", "join", "ls", "approve", "revoke"].map(command => [[command, "--help"], []] as const),
  ] as const) {
    const command = args[0];
    const result = call(...args);
    assert.equal(result.status, 0, args.join(" "));
    assert.equal(result.stderr, "");
    const synopsis = result.stdout.split("\n").filter(line => line.startsWith("  fabric "));
    assert.ok(synopsis.length, `${args.join(" ")} printed no usage line`);
    for (const line of synopsis) assert.ok(line === `  fabric ${command}` || line.startsWith(`  fabric ${command} `), `${args.join(" ")}: ${line}`);
    for (const note of notes) assert.match(result.stdout, note, args.join(" "));
    if (command !== "run") assert.doesNotMatch(result.stdout, /local prefers|Run reports/, args.join(" "));
    if (command !== "share" && command !== "unshare") assert.doesNotMatch(result.stdout, /--allow(?!-guest-network)/, args.join(" "));
  }
});

test("groups validates the entire plan before it opens the fleet", () => {
  const file = join(missing, "groups.json");
  const out = join(missing, "groups-output");
  const group = { id: "first", command: ["true"], cpus: 1, memoryMiB: 128, outputs: [] };
  writeFileSync(file, JSON.stringify({ groups: [group, { ...group, id: "second", outputs: [{ path: "../outside" }] }] }));
  const result = call("groups", file, "--image", "fabric-test:current", "--out", out, "--deadline", "12m", "--json");
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /groups\[1\]\.outputs\[0\]\.path needs a normalized relative file path under \/out/);
});

test("bench help and invalid-mode usage cover all benchmark modes and flags", () => {
  const help = call("bench", "--help");
  const usage = call("bench", "invalid");
  assert.equal(help.status, 0);
  assert.equal(usage.status, 2);
  const flags = " [--rounds N] [--out DIR] [--json]";
  for (const form of [
    "local|portable", "browser [--build-dir DIR]", "mount [--across]", "fleet [--local-providers N] [--backend wasm|native-vm]",
    "workspace (--workspace NAME ... | --local-providers N)",
  ]) {
    const line = `fabric bench ${form}${flags}`;
    assert.ok(help.stdout.includes(line), line);
    assert.ok(usage.stderr.includes(line), line);
  }
  const speed = "fabric bench speed [--size-mib N] [--local-providers 2] [--out DIR] [--json]";
  assert.ok(help.stdout.includes(speed));
  assert.ok(usage.stderr.includes(speed));
  assert.equal(call("bench", "speed", "--size-mib", "0").status, 2);
  assert.match(help.stdout, /fabric bench browser and fabric bench mount write a schema-2 record/);
  assert.match(help.stdout, /npm selects the matching platform package/);
  assert.match(help.stdout, /Apple Silicon and Linux ARM64 and x64/);
  assert.match(help.stdout, /Linux needs QEMU and KVM/);
  assert.match(help.stdout, /Browser and mount find the checkout build or installed remote automatically/);
  assert.match(help.stdout, /Use the checkout CLI for mount --across\. Workspace --local-providers needs checkout fixtures/);
  assert.match(help.stdout, /Workspace --workspace works from an installed CLI when each provider serves a checkout\s+with the benchmark fixtures and dependencies/);
  for (const args of [["local"], ["portable"], ["browser"], ["mount"], ["mount", "--across"], ["fleet"], ["workspace"]]) {
    const result = call("bench", ...args, "--rounds", "0");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--rounds must be a positive integer/, args.join(" "));
  }
});

test("remote mix job names are validated before opening the fleet", () => {
  const run = (...flags: string[]) => call("bench", "span", ...flags, "--mount", "fixtures:/span-bench");
  assert.match(run("--remote-job", "build").stderr, /--remote-job requires --workload mix/);
  for (const args of [["probe"], ["browser"], ["build", "build"], ["$(false)"]]) {
    const result = run("--workload", "mix", "--tier", "base", ...args.flatMap(id => ["--remote-job", id]));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--remote-job needs distinct workload jobs/);
  }
  assert.match(run("--workload", "mix", "--tier", "real", "--image", "tools", "--remote-job", "browser",
    "--remote-job", "project-test").stderr, /reserves the guest mount path/);
});

test("span benchmark accepts two or three named providers for hash and mix", () => {
  const names = ["alpha", "beta", "gamma", "delta"];
  const reservedMount = /The benchmark reserves the guest mount path \/span-bench/;
  const selectTwoOrThree = /Pass --provider two or three times/;
  for (const [workload, count, diagnostic] of [
    ["hash", 2, reservedMount],
    ["hash", 3, reservedMount],
    ["hash", 1, selectTwoOrThree],
    ["hash", 4, selectTwoOrThree],
    ["mix", 2, reservedMount],
    ["mix", 3, reservedMount],
    ["command", 2, /The command workload needs native-vm/],
    ["command", 3, /Pass --provider twice/],
  ] as const) {
    const providers = names.slice(0, count).flatMap(name => ["--provider", name]);
    const result = call("bench", "span", "--workload", workload, ...providers,
      ...(workload === "mix" ? ["--tier", "base"] : []), "--mount", "fixtures:/span-bench");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, diagnostic, `${workload} with ${count} named providers`);
  }
});

test("span benchmark accepts three loopback providers only for mix", () => {
  const reservedMount = /The benchmark reserves the guest mount path \/span-bench/;
  const loopbackCount = /--local-providers needs two providers, or three for mix/;
  for (const [workload, count, diagnostic] of [
    ["hash", "2", reservedMount],
    ["hash", "3", loopbackCount],
    ["mix", "3", reservedMount],
    ["command", "3", loopbackCount],
  ] as const) {
    const result = call("bench", "span", "--workload", workload, "--local-providers", count,
      ...(workload === "mix" ? ["--tier", "base"] : []), "--mount", "fixtures:/span-bench");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, diagnostic, `${workload} with ${count} loopback providers`);
  }
});

test("provider commands expose and validate guest memory budgets before identity or build work", () => {
  const home = join(missing, "unwritable-memory-budget");
  writeFileSync(home, "", { mode: 0o600 });
  for (const command of ["up", "join"]) {
    assert.match(call(command, "--help").stdout, /--memory-budget-mib N/);
    for (const budget of ["63", "NaN", "9007199254740991", "64"]) {
      const result = spawnSync(process.execPath, [bin, command, "--memory-budget-mib", budget, "--listen", "127.0.0.1:0"], {
        encoding: "utf8", env: { ...process.env, FABRIC_HOME: home,
          UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      if (budget === "64") {
        assert.ok(result.stderr.includes(home), result.stderr);
        assert.match(result.stderr, /mkdir/);
      } else {
        assert.match(result.stderr, /memoryBudgetMiB/);
        assert.ok(!result.stderr.includes(home), result.stderr);
      }
      assert.doesNotMatch(result.stderr, /Unknown option|mf-manifest|npm run build/);
    }
  }
});

test("provider commands expose and validate the size of a native guest's work disk", () => {
  for (const command of ["up", "join"]) {
    assert.match(call(command, "--help").stdout, /--work-disk-mib N/);
    for (const size of ["-1", "1.5", "NaN", "", "15", "9007199254740992"]) {
      const result = call(command, `--work-disk-mib=${size}`);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /--work-disk-mib must be an integer of at least 16/);
    }
  }
});

test("provider commands expose and validate the live host memory floor", () => {
  for (const command of ["up", "join"]) {
    assert.match(call(command, "--help").stdout, /--memory-floor-mib N/);
    for (const floor of ["-1", "1.5", "NaN", "", "9007199254740992"]) {
      const result = call(command, `--memory-floor-mib=${floor}`);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /--memory-floor-mib must be a non-negative integer/);
    }
  }
});

test("unsupported invocations fail before running a workload", () => {
  for (const [args, diagnostic] of [
    [["run", "--on", "alpha", "--local", "uname"], /Choose one of/],
    [["run", "--"], /Pass a Linux command after --/],
    [["run", "--preset", "invalid", "--", "uname"], /Unknown preset/],
    [["run", "--report-fd", "1", "--", "uname"], /descriptor of 3 or higher/],
    [["run", "--json", "--", "uname"], /Use --json with --dry-run\. Run output goes to stdout, reports to stderr and the receipt to --report-fd\./],
    [["run", "--deadline", "5s", "--", "uname"], /--deadline applies only to --preset fleet/],
    [["run", "--cpus", "0", "--", "uname"], /--cpus needs a whole number of at least 1/],
    [["run", "--memory-mib", "32", "--", "uname"], /--memory-mib needs a whole number of at least 64/],
    [["run", "--preset", "portable", "--memory-mib", "4096", "--", "uname"], /wasm guest, which takes at most 2048 MiB/],
    [["run", "--preset", "fleet", "--deadline", "soon", "--", "uname"], /positive duration/],
    [["run", "--preset", "portable", "--root", "root.tar", "--", "true"],
      /The portable preset runs a wasm guest, which cannot start from a root archive\. Use the local or fleet preset\./],
    [["run", "--image", ""], /--image needs a Docker image reference/],
    [["run", "--root", "root.tar", "--image", "node:24"], /Choose either --image or --root/],
    [["run", "--preset", "portable", "--image", "node:24"], /cannot start from a Docker image/],
    [["run", "--preset", "fleet", "--image", "node:24", "--mount", ".:/work"],
      /live local directory mount needs --preset local.*Fleet jobs mount Fabric exports by name/],
    [["run", "--image", "node:24", "--mount", "fixtures:/work"], /native process and cannot mount an export/],
    [["run", "--platform", "linux/arm64", "--", "true"], /--platform selects the platform of an --image or --root\./],
    [["run", "--preset", "fleet", "--root", "root.tar", "--platform", "arm64", "--", "true"], /--platform needs linux\/ARCH, such as linux\/arm64/],
    [["run", "--preset", "fleet", "--image", "node:24", "--platform", "linux/arm/v7"], /--platform needs linux\/ARCH/],
    [["run", "--image", "node:24", "--platform", `linux/${foreignArchitecture}`],
      new RegExp(`A local native VM runs linux/${hostArchitecture} guests\\. Use --preset fleet for linux/${foreignArchitecture}\\.`)],
    [["run", "--mount", "./fixture:/work:bad", "--", "true"], /live local directory/],
    [["run", "--root", "root.tar", "--mount", "fixtures:/work", "--", "true"], /native process and cannot mount an export/],
    [["run", "--cwd", "work", "--", "true"], /--cwd needs an absolute path in the guest\./],
    [["run", "--env", "CI", "--", "true"], /--env needs KEY=VALUE\./],
    [["run", "--env", "=1", "--", "true"], /--env needs KEY=VALUE\./],
    [["run", "--user", "", "--", "true"], /--user needs a user name or a numeric uid\./],
    [["run", "--timeout", "soon", "--", "true"], /--timeout needs a positive duration in ms, s, m, or h\. A bare number is seconds\./],
    [["run", "--timeout", "0", "--", "true"], /--timeout needs a positive duration/],
    [["batch"], /Use fabric batch FILE/],
    [["batch", "jobs.txt", "--deadline", "0"], /positive duration/],
    [["open", "--not-a-flag"], /Unknown option/],
    [["share"], /Usage: fabric share/],
    [["share", join(missing, "fixtures")], /No such directory/],
    [["shell", "--mount", "fixtures"], /native process and cannot mount/],
    [["run", "--mount", "fixtures:/work", "--", "true"], /native process and cannot mount/],
    [["bench", "fleet", "--local-providers", "1"], /integer from 2 to 24/],
    [["bench", "portable", "--rounds", "0"], /positive integer/],
    [["bench", "portable", "stray"], /Unexpected argument/],
    [["bench", "local", "--not-a-flag"], /Unknown option/],
  ] as const) {
    const result = call(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
});

test("a read-only report descriptor is rejected before a workload", () => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-cli-report-"));
  const report = join(directory, "report");
  writeFileSync(report, "keep\n");
  const fd = openSync(report, "r");
  try {
    const result = spawnSync(process.execPath, [bin, "run", "--report-fd", "3", "--", "true"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", fd],
      env: isolated,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /not writable/);
    assert.doesNotMatch(result.stderr, /mf-manifest|npm run build|native-vm/);
    assert.equal(readFileSync(report, "utf8"), "keep\n");

    const closed = spawnSync(process.execPath, [bin, "run", "--report-fd", "200", "--", "true"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: isolated,
    });
    assert.ifError(closed.error);
    assert.equal(closed.status, 2);
    assert.equal(closed.stdout, "");
    assert.match(closed.stderr, /not open/);
    assert.doesNotMatch(closed.stderr, /mf-manifest|npm run build/);
  } finally {
    closeSync(fd);
    rmSync(directory, { recursive: true });
  }
});

test("open reports a missing build before serving", () => {
  const result = call("open", "--no-browser");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Missing .*client\/index.html/);
  assert.doesNotMatch(result.stderr, /127\.0\.0\.1/);
});

test("an across-mount publication refuses a home that is not a directory before it starts a share", () => {
  const home = join(missing, "mount-bench-home");
  writeFileSync(home, "not a provider directory");
  const result = spawnSync(process.execPath, [bin, "bench", "mount", "--across", "--rounds", "1"], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes(`Fabric cannot stage files under ${join(home, "staging", "mount-bench")}: ${home} is not a directory.`), result.stderr);
  assert.doesNotMatch(result.stderr, /fabric share exited/);
});

test("a failed across-mount publication exits with the share process diagnostic", () => {
  const home = join(missing, "mount-bench-empty-home");
  mkdirSync(home);
  const result = spawnSync(process.execPath, [bin, "bench", "mount", "--across", "--rounds", "1"], {
    encoding: "utf8",
    env: { ...process.env, FABRIC_HOME: home },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /fabric share exited .* before publishing/);
  assert.ok(result.stderr.includes(home), result.stderr);
  assert.deepEqual(readdirSync(home).sort(), ["staging"], "the share started, so the export was staged under the home");
});

test("doctor names missing build inputs and portable refuses to run without them", () => {
  const doctor = call("doctor");
  assert.equal(doctor.status, 1);
  assert.equal(doctor.stderr, "");
  assert.match(doctor.stdout, /wasm \(emulated\) unavailable.*mf-manifest\.json.*npm run build/);
  assert.match(doctor.stdout, /native-vm \(native\) unavailable\./);
  if (doctor.stdout.includes("ships no unkernel-vz")) {
    assert.match(doctor.stdout, /Run node scripts\/build-native\.mjs to build and sign the helper/);
  }

  const run = call("run", "--preset", "portable", "--", "uname", "-a");
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /mf-manifest\.json.*npm run build/);
  // A run without a guest exit status ends with its job state on the last line, after the problem.
  assert.match(run.stderr, /npm run build\.\nfabric: refused · \S+ · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);
});

test("doctor and a provider refuse the Wasm guest on a Node.js without JSPI", t => {
  const withoutJspi = "data:text/javascript,delete WebAssembly.Suspending; delete WebAssembly.promising;";
  const home = mkdtempSync(join(tmpdir(), "fabric-no-jspi-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const spawnWithout = (...args: string[]) => spawnSync(process.execPath, ["--import", withoutJspi, bin, ...args], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home }, timeout: 60_000,
  });
  const doctor = spawnWithout("doctor");
  assert.match(doctor.stdout, /wasm \(emulated\) unavailable\. Node\.js v[\d.]+ lacks WebAssembly JSPI.*Use Node\.js 24\.20 or newer\.\n/);
  assert.doesNotMatch(doctor.stdout, /npm run build/);
  const up = spawnWithout("up", "--listen", "127.0.0.1:0", "--no-announce");
  assert.notEqual(up.status, 0);
  assert.match(up.stderr, /lacks WebAssembly JSPI/);
});

for (const preset of ["local", "portable"]) {
  test(`fabric run --preset ${preset} resolves its identity before starting a command`, () => {
    const home = join(missing, `unwritable-${preset}`);
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(join(home, "identity.pem"));
    const result = spawnSync(process.execPath, [
      bin, "run", "--no-project", "--preset", preset, "--", "printf", "command ran",
    ], { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Could not initialize Fabric provider identity/);
    assert.ok(result.stderr.includes(home));
  });
}

/** Run the CLI as `fabric ARGS | head -c1` does: read the first output, then close the pipe. */
async function firstChunk(...args: string[]) {
  const child = spawn(process.execPath, [bin, ...args], {
    env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdout.once("data", () => child.stdout.destroy());
  const [status] = await once(child, "close");
  return { status, stderr };
}

test("a reader that exits early ends output quietly instead of an EPIPE stack", async () => {
  // help all writes about 30 KiB in one call, more than a pipe holds; doctor writes line by line after its probes.
  const help = await firstChunk("help", "all");
  assert.deepEqual(help, { status: 0, stderr: "" });
  const doctor = await firstChunk("doctor");
  assert.equal(doctor.stderr, "");
  assert.equal(doctor.status, 1, "doctor still reports the missing build through its status");
});

test("fabric run --root refuses to fall back to wasm when the native VM is unavailable", t => {
  const home = mkdtempSync(join(tmpdir(), "fabric-cli-root-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const archive = join(home, "root.tar");
  writeFileSync(join(home, "file"), "fixture");
  const tar = spawnSync("tar", ["-cf", archive, "-C", home, "file"], { encoding: "utf8" });
  assert.ifError(tar.error);
  assert.equal(tar.status, 0, tar.stderr);
  const result = spawnSync(process.execPath, [bin, "run", "--no-project", "--root", archive, "--", "true"], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^fabric: --root needs the native-vm guest, which is unavailable here\. \S/m);
  assert.doesNotMatch(result.stderr, /Falling back/);
});

test("fabric run --input refuses a Span, a mount over its directory, a bad name and a missing file before any job", () => {
  const home = mkdtempSync(join(tmpdir(), "fabric-cli-input-"));
  try {
    const file = join(home, "prompt.txt");
    writeFileSync(file, "hello");
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, "run", ...args], { encoding: "utf8", env: { ...isolated, FABRIC_HOME: join(home, "state") } });
    for (const [args, message] of [
      [["--distributed", "--no-project", "--input", file, "--", "true"], /--input reaches one guest\. Remove --distributed or --span/],
      [["--span", "--input", file, "--", "pnpm", "test"], /--input reaches one guest/],
      [["--auto", "--input", file, "true"], /Use explicit placement with --mount, --input, --deadline or direct networking/],
      [["--preset", "fleet", "--no-project", "--mount", "data:/fabric/inputs/extra", "--input", file, "--", "true"], /--input already occupies \/fabric\/inputs/],
      [["--preset", "fleet", "--no-project", "--mount", "data:/fabric", "--input", file, "--", "true"], /--input already occupies \/fabric\/inputs/],
      [["--no-project", "--input", `bad name=${file}`, "--", "true"], /--input cannot name a guest file "bad name"/],
      [["--no-project", "--input", file, "--input", `PROMPT.TXT=${file}`, "--", "true"], /--input names PROMPT\.TXT twice/],
      [["--no-project", "--input", join(home, "absent"), "--", "true"], /--input found no file at /],
      [["--no-project", "--input", home, "--", "true"], /--input needs a file and .* is not one/],
      [["--no-project", "--dry-run", "--input", join(home, "absent"), "--", "true"], /--input found no file at /],
    ] as const) {
      const result = run(...args);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, message);
    }
    assert.deepEqual(readdirSync(home).sort(), ["prompt.txt"], "a refused run stages nothing and records no job");
    assert.match(call("help", "run").stdout, /--input FILE hands the command a file of any size\. The guest reads it read-only at \/fabric\/inputs\/NAME/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

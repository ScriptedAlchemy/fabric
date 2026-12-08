import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const missing = mkdtempSync(join(tmpdir(), "fabric-cli-empty-"));
test.after(() => rmSync(missing, { recursive: true }));

function call(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("help works without build artifacts", () => {
  for (const args of [[], ["--help"], ["help"]]) {
    const result = call(...args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /fabric run --preset portable -- uname -sm/);
    assert.match(result.stdout, /fabric run .* \[-- COMMAND/);
    assert.match(result.stdout, /fabric doctor/);
    assert.match(result.stdout, /fabric open/);
    assert.match(result.stdout, /fabric share DIR/);
    assert.match(result.stdout, /fabric bench local\|portable/);
    assert.match(result.stdout, /fabric bench mount --across \[--local-providers N\]/);
    assert.match(result.stdout, /fabric up /);
    assert.match(result.stdout, /fabric service install/);
  }
});

test("fabric help COMMAND opens the same reference as COMMAND --help", () => {
  const result = call("help", "run");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, call("run", "--help").stdout);
  assert.equal(call("help", "typo").status, 2);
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
      /--root needs a native VM in the local or fleet preset/, /a local native VM run is\nstopped after one hour/]],
    [["run", "--preset", "fleet", "-h"], [/^fleet picks a ready enrolled provider/m]],
    [["batch", "--help"], [/^Batch files accept/m, /--json emits job records/]],
    [["doctor", "-h"], []],
    [["open", "-h"], [/^fabric open serves/m, /--no-browser/]],
    [["share", "--help"], [/^fabric share exports DIR/m, /^--mode is rw/m]],
    [["unshare", "--help"], [/or fabric unshare\.$/m]],
    [["shell", "--help"], []],
    [["bench"], [/^fabric bench exits 0/m]],
    [["bench", "--help"], [/^fabric bench fleet compares/m]],
    [["bench", "mount", "--help"], [/fabric bench mount --across compares/]],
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
    if (command !== "share" && command !== "unshare") assert.doesNotMatch(result.stdout, /--allow/, args.join(" "));
  }
});

test("bench help and invalid-mode usage cover all benchmark modes and flags", () => {
  const help = call("bench", "--help");
  const usage = call("bench", "invalid");
  assert.equal(help.status, 0);
  assert.equal(usage.status, 2);
  const flags = " [--rounds N] [--out DIR] [--json]";
  for (const form of [
    "local|portable", "browser [--build-dir DIR]", "mount [--dist DIR]",
    "mount --across [--local-providers N]", "fleet [--local-providers N] [--backend wasm|native-vm]",
    "workspace (--workspace NAME ... | --local-providers N)",
  ]) {
    const line = `fabric bench ${form}${flags}`;
    assert.ok(help.stdout.includes(line), line);
    assert.ok(usage.stderr.includes(line), line);
  }
  assert.match(help.stdout, /fabric bench browser and fabric bench mount write a schema-2 record/);
  assert.match(help.stdout, /An installed CLI runs portable, fleet, and the Wasm arm of local/);
  assert.match(help.stdout, /The local native arm needs\s+a Linux image and, on macOS, a separately built helper/);
  assert.match(help.stdout, /Browser and local mount find the checkout build or installed remote automatically/);
  assert.match(help.stdout, /Use the checkout CLI for mount --across\. Workspace --local-providers needs checkout fixtures/);
  assert.match(help.stdout, /Workspace --workspace works from an installed CLI when each provider serves a checkout\s+with the benchmark fixtures and dependencies/);
  for (const args of [["local"], ["portable"], ["browser"], ["mount"], ["mount", "--across"], ["fleet"], ["workspace"]]) {
    const result = call("bench", ...args, "--rounds", "0");
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--rounds must be a positive integer/, args.join(" "));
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
    [["run", "uname", "-a"], /positionals|argument/i],
    [["run", "--"], /Pass a Linux command after --/],
    [["run", "--preset", "invalid", "--", "uname"], /Unknown preset/],
    [["run", "--report-fd", "1", "--", "uname"], /descriptor of 3 or higher/],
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
      /live local directory mount needs --preset local.*include the files in --image or --root.*mount a Fabric export by name/],
    [["run", "--image", "node:24", "--mount", "fixtures:/work"], /--image and a Fabric export mount cannot be combined/],
    [["run", "--mount", "./fixture:/work:bad", "--", "true"], /live local directory/],
    [["run", "--preset", "fleet", "--root", "root.tar", "--mount", "fixtures:/work", "--", "true"],
      /--root and --mount cannot be combined\. A root runs in a native-vm guest, which mounts no Fabric export\. Put the files in the root archive\./],
    [["run", "--root", "root.tar", "--mount", "fixtures:/work", "--", "true"], /--root and --mount cannot be combined/],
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
      env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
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
      env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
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

test("a failed across-mount publication exits promptly with the share process diagnostic", () => {
  const home = join(missing, "mount-bench-home");
  writeFileSync(home, "not a provider directory");
  const result = spawnSync(process.execPath, [bin, "bench", "mount", "--across", "--rounds", "1"], {
    encoding: "utf8", timeout: 8000, killSignal: "SIGKILL",
    env: { ...process.env, FABRIC_HOME: home },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /fabric share exited .* before publishing/);
  assert.ok(result.stderr.includes(home), result.stderr);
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

const localModule = new URL("../src/local.ts", import.meta.url).href;
const guestFixture = `
  export const checkNative = () => {};
  export const prepareWasm = () => {};
  export const nativeGuest = () => {};
  export function localNative(request, { stdout }) {
    stdout(Buffer.from(JSON.stringify(request)));
    return {
      exitCode: 7,
      backend: { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: "${"a".repeat(64)}" },
      timings: { queuedMs: 0, bootMs: 1, execMs: 2, stopMs: 3 },
      observed: { online: "0-1", onlineCpus: 2, linuxMemTotalMiB: 480 },
      ...(request.root && { root: { sha256: "${"b".repeat(64)}", cache: "miss", buildMs: 1250 } }),
    };
  }
  export const localWasm = localNative;
`;
const guestLoader = `
  import { registerHooks } from "node:module";
  registerHooks({
    load(url, context, nextLoad) {
      if (url !== ${JSON.stringify(localModule)}) return nextLoad(url, context);
      return { format: "module", source: ${JSON.stringify(guestFixture)}, shortCircuit: true };
    }
  });
`;

for (const preset of ["local", "portable"]) {
  test(`fabric run --preset ${preset} resolves its identity before starting a command`, () => {
    const home = join(missing, `unwritable-${preset}`);
    writeFileSync(home, "", { mode: 0o600 });
    const result = spawnSync(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(guestLoader)}`,
      bin, "run", "--preset", preset, "--", "printf", "command ran",
    ], { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Could not initialize Fabric provider identity/);
    assert.ok(result.stderr.includes(home));
  });
}


test("fabric run hands its flags to the guest as one request and reports the root in the receipt", t => {
  const home = mkdtempSync(join(tmpdir(), "fabric-cli-request-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(guestLoader)}`, bin, "run", ...args],
      { encoding: "utf8", env: { ...process.env, FABRIC_HOME: home } });
    assert.equal(result.status, 7, result.stderr);
    const receipt = /^fabric: receipt (.*)$/m.exec(result.stderr)?.[1];
    assert.ok(receipt, result.stderr);
    return { request: JSON.parse(result.stdout), receipt: JSON.parse(receipt) };
  };
  const rooted = run("--root", "/data/root.tar", "--cpus", "20", "--memory-mib", "49152", "--user", "1000", "--cwd", "/work",
    "--env", "CI=1", "--env", "FLAGS=a=b", "--timeout", "30m", "--", "pnpm", "-r", "test");
  assert.deepEqual(rooted.request, { command: ["pnpm", "-r", "test"], size: { cpus: 20, memoryMiB: 49152 }, root: "/data/root.tar",
    cwd: "/work", env: { CI: "1", FLAGS: "a=b" }, user: "1000", timeoutMs: 1_800_000 });
  assert.deepEqual(rooted.receipt.root, { sha256: "b".repeat(64), cache: "miss", buildMs: 1250 });
  const plain = run("--preset", "portable", "--timeout", "2h", "--", "true");
  assert.deepEqual(plain.request, { command: ["true"], size: {}, timeoutMs: 7_200_000 });
  assert.equal("root" in plain.receipt, false);
});

test("fabric run --root refuses to fall back to wasm when the native VM is unavailable", t => {
  const home = mkdtempSync(join(tmpdir(), "fabric-cli-root-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [bin, "run", "--root", join(home, "root.tar"), "--", "true"], {
    encoding: "utf8", env: { ...process.env, FABRIC_HOME: home, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^fabric: --root needs the native-vm guest, which is unavailable here\. \S/m);
  assert.doesNotMatch(result.stderr, /Falling back/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  for (const args of [[], ["--help"], ["run", "--help"], ["doctor", "-h"]]) {
    const result = call(...args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /fabric run .* -- COMMAND/);
    assert.match(result.stdout, /fabric doctor/);
  }
});

test("unsupported invocations fail before running a workload", () => {
  for (const [args, diagnostic] of [
    [["run", "uname", "-a"], /positionals|argument/i],
    [["run", "--"], /Pass a Linux command after --/],
    [["run", "--preset", "fleet", "--", "uname"], /Unknown preset/],
    [["run", "--report-fd", "1", "--", "uname"], /descriptor of 3 or higher/],
    [["batch"], /Unknown command/],
  ] as const) {
    const result = call(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
});

test("doctor names missing build inputs and portable refuses to run without them", () => {
  const doctor = call("doctor");
  assert.equal(doctor.status, 1);
  assert.equal(doctor.stderr, "");
  assert.match(doctor.stdout, /wasm \(emulated\) unavailable.*mf-manifest\.json.*npm run build/);
  assert.match(doctor.stdout, /native-vm \(native\) unavailable\./);

  const run = call("run", "--preset", "portable", "--", "uname", "-a");
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /mf-manifest\.json.*npm run build/);
});

const localModule = new URL("../src/local.ts", import.meta.url).href;
const guestFixture = `
  export const checkNative = () => {};
  export const prepareWasm = () => {};
  export function localNative([, output], _signal, stdout) {
    stdout(Buffer.from(output));
    return { exitCode: 7 };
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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { Evaluator, Lexer, Parser, data } from "@actions/expressions";
import { parse } from "yaml";
import { buildArguments } from "../scripts/build-packages.mjs";
import { gateEnvironment, gateFailureReport, gateSkips } from "../scripts/gate.mjs";

const demos = new URL("../demos/", import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const archiveSmoke = "demos/services/smoke.mjs";

test("the smoke workflow invokes package scripts that exist", () => {
  const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
  for (const [, name] of workflow.matchAll(/\bnpm run ([\w:-]+)/g)) {
    assert.ok(Object.hasOwn(scripts, name), `the workflow invokes missing npm script ${name}`);
  }
});

test("the smoke workflow checks stacked and retargeted pull requests without skipping validation jobs", () => {
  const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
  const pullRequest = workflow.match(/^  pull_request:\n((?:    .*\n|\n)*)/m)?.[1];
  assert.ok(pullRequest, "the workflow subscribes to pull requests");
  assert.doesNotMatch(pullRequest, /^    (?:branches|branches-ignore|paths|paths-ignore):/m,
    "every PR base and changed path receives the full gate");
  const types = pullRequest.match(/^    types: \[([^\]]*)\]/m)?.[1].split(",").map(type => type.trim()) ?? [];
  for (const type of ["opened", "synchronize", "reopened", "edited"]) {
    assert.ok(types.includes(type), `pull_request subscribes to ${type}`);
  }
  // A base edit needs fresh validation; title/body edits also run it. Skipping those jobs could replace a failed check.
  for (const name of ["checks", "kernel", "smoke"]) {
    const job = workflow.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, "m"))?.[1];
    assert.ok(job, `the ${name} job exists`);
    assert.doesNotMatch(job, /^    if:/m, `the ${name} job is not filtered by PR activity`);
  }
});

test("test:demos runs all demo smokes that need only the build", () => {
  const smokes = readdirSync(demos, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(({ name }) => ["smoke.mjs", "smoke.test.mjs"]
      .filter(file => existsSync(new URL(`${name}/${file}`, demos)))
      .map(file => `demos/${name}/${file}`))
    .filter(smoke => smoke !== archiveSmoke)
    .sort();
  assert.ok(smokes.length >= 6);
  const commands = (scripts["test:demos"] ?? "").replace(/\bnpm run ([\w:-]+)/g, (_, name) => scripts[name] ?? "");
  assert.deepEqual([...commands.matchAll(/\bdemos\/[^\s]+\/smoke(?:\.test)?\.mjs\b/g)].map(([file]) => file).sort(), smokes);
  assert.match(scripts["test:services"], /demos\/services\/smoke\.mjs/);
  assert.equal(scripts.gate, "node scripts/gate.mjs");
  const gate = readFileSync(new URL("../scripts/gate.mjs", import.meta.url), "utf8");
  assert.match(gate, /\[npm, "run", "test:demos"\]/, "the gate uses the full demo command");
  // On 2026-12-09 the gate host and every deployed build still carried a native VM image built on 2026-12-08.
  assert.match(gate, /\["images", \(\) => \[process\.execPath, "scripts\/build-native-vm-images\.mjs"\]\]/, "the gate rebuilds the native VM images");
});

test("npm test rebuilds what its tests run before it runs them", () => {
  // Three times on 2026-12-08 a test ran a build older than its source: a CLI bundle that still required a deleted
  // header, a packed package missing a new module, and the macOS VM helper after its source had changed.
  const pretest = (scripts.pretest ?? "").replace(/\bnpm run ([\w:-]+)/g, (_, name) => scripts[name] ?? "");
  // A fourth on 2026-12-09: Rslib wrote a new module's JavaScript, and only tsc writes its declarations.
  assert.match(pretest, /^node scripts\/check-installed-dependencies\.mjs && /, "pretest checks installed dependencies first");
  assert.match(pretest, /\btsc -b\b/, "pretest writes package declarations");
  assert.match(pretest, /(?:^| && )node scripts\/build-packages\.mjs(?: && |$)/, "pretest calls the unfiltered package build");
  assert.deepEqual(buildArguments(), ["build"], "the unfiltered package build includes every package and the CLI bundle");
  assert.match(pretest, /npm rebuild --workspace @fabric\/cli/, "pretest links the CLI bin");
  assert.match(pretest, /scripts\/build-federation\.mjs --when-built && node scripts\/build-native/,
    "pretest refreshes an existing federation build before building its helpers");
  assert.equal(scripts["build:federation"], "node scripts/build-federation.mjs");
  assert.match(pretest, /scripts\/build-native\.mjs --when-built/, "pretest rebuilds native helpers when the checkout has a federation build");
});


test("the gate distinguishes named capability skips from incomplete checks", () => {
  const output = [
    "﹣ one # hypervisor is vz",
    "  ﹣ two # needs KVM",
    "﹣ three # needs RDMA",
    "﹣ four # needs Chromium",
    "﹣ five # the checkout is not built",
    "﹣ six (0ms)",
  ].join("\n");
  assert.deepEqual(gateSkips(output), [
    { reason: "hypervisor is vz", allowed: true },
    { reason: "needs KVM", allowed: true },
    { reason: "needs RDMA", allowed: true },
    { reason: "needs Chromium", allowed: true },
    { reason: "the checkout is not built", allowed: false },
    { reason: "unspecified", allowed: false },
  ]);
});

test("a gate step finds the host's browsers, and a Chromium skip fails where Chromium launches", () => {
  // On 2026-12-08 the Acer had Chromium installed and the gate still passed with every browser check skipped.
  // Each step ran with its own cache directory, and on Linux Playwright looks for its browsers there.
  const linux = gateEnvironment("/tmp/gate", { HOME: "/home/user", UNKERNEL_BUILD_DIR: "elsewhere" }, "linux", "/home/user");
  assert.equal(linux.XDG_CACHE_HOME, "/tmp/gate/cache");
  assert.equal(linux.PLAYWRIGHT_BROWSERS_PATH, "/home/user/.cache/ms-playwright");
  assert.equal(linux.UNKERNEL_BUILD_DIR, undefined);
  assert.equal(gateEnvironment("/tmp/gate", { XDG_CACHE_HOME: "/var/cache/user" }, "linux", "/home/user").PLAYWRIGHT_BROWSERS_PATH,
    "/var/cache/user/ms-playwright");
  assert.equal(gateEnvironment("/tmp/gate", { PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers" }, "linux", "/home/user").PLAYWRIGHT_BROWSERS_PATH,
    "/opt/browsers");
  // macOS keeps its browsers outside the cache directory the gate replaces.
  assert.equal(gateEnvironment("/tmp/gate", {}, "darwin", "/Users/user").PLAYWRIGHT_BROWSERS_PATH, undefined);

  const output = "﹣ one # needs Chromium\n﹣ two # needs KVM";
  assert.deepEqual(gateSkips(output, { chromium: false }).map(skip => skip.allowed), [true, true]);
  assert.deepEqual(gateSkips(output, { chromium: true }).map(skip => skip.allowed), [false, true]);
});

test("the gate rejects capability skips on a host that has the capability", () => {
  const reasons = ["needs Linux", "needs KVM", "needs a native VM and /dev/shm", "needs /dev/shm",
    "needs a physical Linux ARM64 host", "needs ARM64 KVM for native Span", "needs an ARM64 Linux C compiler", "hypervisor is vz"];
  const output = reasons.map((reason, index) => `﹣ ${index} # ${reason}`).join("\n");
  const linux = { chromium: true, platform: "linux", arch: "arm64", kvm: true, shm: true };
  assert.deepEqual(gateSkips(output, linux).map(skip => skip.allowed), reasons.map(() => false));
  const withoutKvm = { ...linux, kvm: false };
  assert.deepEqual(gateSkips("﹣ one # needs KVM\n﹣ two # needs a native VM and /dev/shm", withoutKvm)
    .map(skip => skip.allowed), [true, true]);
  const withoutShm = { ...linux, shm: false };
  assert.deepEqual(gateSkips("﹣ one # needs /dev/shm\n﹣ two # needs a native VM and /dev/shm", withoutShm)
    .map(skip => skip.allowed), [true, true]);
  const x64 = { ...linux, arch: "x64" };
  assert.deepEqual(gateSkips("﹣ one # needs a physical Linux ARM64 host\n﹣ two # needs an ARM64 Linux C compiler", x64)
    .map(skip => skip.allowed), [true, true]);
  const mac = { chromium: true, platform: "darwin", arch: "arm64", kvm: false, shm: false };
  assert.deepEqual(gateSkips("﹣ one # needs Linux\n﹣ two # needs KVM\n﹣ three # needs a native VM and /dev/shm", mac)
    .map(skip => skip.allowed), [true, true, true]);
});

test("a failed gate step names the failed tests, however far above the end they are", () => {
  const passing = Array.from({ length: 300 }, (_, i) => ` ✓ later file ${i}`);
  const output = ["✔ an early test", "✖ the test that failed (12ms)", "  ✖ its subtest (3ms)", ...passing, "✖ failing tests:", "✖ the test that failed (12ms)"].join("\n");
  const report = gateFailureReport(output).split("\n");
  assert.deepEqual(report.slice(0, 5), ["Failed tests:", "✖ the test that failed (12ms)", "✖ its subtest (3ms)", "✖ failing tests:", ""]);
  assert.equal(report.length, 5 + 100);
  // A step that failed without a failed test line, such as a build, still shows where it stopped.
  assert.deepEqual(gateFailureReport("compiling\nerror: no such file").split("\n"), ["compiling", "error: no such file"]);
});

test("the span smoke leaves the backend to openSpan, which runs native members only where the agent can", () => {
  // The span agent is Linux ARM64. On 2026-12-10 the smoke pinned native-vm on any host whose native probe passed, x64 included.
  const smoke = readFileSync(new URL("span/smoke.mjs", demos), "utf8");
  assert.doesNotMatch(smoke, /\bBACKEND\b|checkNative/);
});

test("the manual Fabric experiment checks out main with read-only permissions and runs the Span script", () => {
  const workflow = readFileSync(new URL("../.github/workflows/fabric-actions.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on: workflow_dispatch\n\npermissions:\n  contents: read\n\njobs:/m);
  assert.match(workflow, /runs-on: fabric-span-arm64\n    timeout-minutes: 360/);
  assert.doesNotMatch(workflow, /id-token|secrets\./);
  assert.match(workflow, /actions\/checkout@[0-9a-f]{40} .*\n        with:\n          persist-credentials: false/);
  assert.match(workflow, /run: bash scripts\/actions-span\.sh/);
});

test("the Actions experiment rejects a local fallback even if the origin tests succeed", { skip: process.platform !== "linux" }, () => {
  const result = spawnSync("bash", ["scripts/actions-span.sh"], {
    encoding: "utf8", cwd: new URL("../", import.meta.url), env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Span did not dispatch the peer tests to another guest/);
  assert.match(result.stdout, /pass [1-9]/);
  assert.match(result.stdout, /fail 0/);
});

test("only the owner on main can dispatch the experiments and only a fresh hosted runner joins the tailnet", () => {
  for (const name of ["fabric-actions", "fabric-tailnet"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    assert.match(workflow, /^on: workflow_dispatch$/m);
    assert.match(workflow, /^    if: github\.ref == 'refs\/heads\/main' && github\.actor_id == github\.repository_owner_id && github\.triggering_actor == github\.repository_owner$/m);
    if (name === "fabric-tailnet") {
      assert.match(workflow, /runs-on: ubuntu-26\.04\n    permissions:\n      id-token: write/);
      assert.match(workflow, /tailscale\/github-action@[0-9a-f]{40}/);
      assert.match(workflow, /"SHA256:\$\{digest%% \*\}" == "\$PIN"/);
      assert.doesNotMatch(workflow, /checkout@|authkey:|oauth-secret:/);
    }
  }
});

function evaluate(expression, contexts) {
  const { tokens } = new Lexer(expression.replace(/^\$\{\{|\}\}$/g, "")).lex();
  const parsed = new Parser(tokens, Object.keys(contexts), []).parse();
  return new Evaluator(parsed, JSON.parse(JSON.stringify(contexts), data.reviver)).evaluate().value;
}

test("Fabric CI routes each job by owner, source, architecture and controller expiry", () => {
  const { jobs } = parse(readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8"));
  const rows = ["kernel", "checks", "smoke"].flatMap(name => {
    const job = jobs[name];
    return job.strategy.matrix.include.map(matrix => ({ expression: job["runs-on"], matrix }));
  });
  const owner = { actor_id: "1", repository_owner_id: "1", triggering_actor: "owner", repository_owner: "owner", run_attempt: "1" };
  const iso = "2026-12-19T01:03:00Z";
  const unix = Date.parse(iso) / 1000;
  const ready = JSON.stringify({ iso, unix });
  const expired = JSON.stringify({ iso: "2026-12-19T01:02:00Z", unix: unix - 60 });
  const pr = { user: { id: 1 }, head: { repo: { id: 10 } }, updated_at: "2026-12-19T01:02:59Z" };
  const pull = (change = {}) => ({ event_name: "pull_request", ref: "refs/pull/2/merge",
    event: { repository: { id: 10 }, pull_request: { ...pr, ...change } } });
  const push = (time = unix - 1) => ({ event_name: "push", ref: "refs/heads/main", event: { repository: { pushed_at: time } } });
  const manual = { event_name: "workflow_dispatch", ref: "refs/heads/main" };
  function routes(event, overrides = {}, inputs = {}) {
    const vars = { FABRIC_CI_ARM64: "true", FABRIC_CI_X64: "true", FABRIC_CI_ARM64_READY: ready, FABRIC_CI_X64_READY: ready, ...overrides };
    return rows.map(({ expression, matrix }) => evaluate(expression, { github: { ...owner, ...event }, matrix, vars, inputs }));
  }
  const arm = "fabric-ci-arm64";
  const x64 = "fabric-ci-x64";
  const fabric = [arm, arm, x64, arm];
  const hosted = ["ubuntu-26.04-arm", "ubuntu-26.04", "ubuntu-24.04", "ubuntu-24.04-arm"];
  for (const event of [push(), pull()]) {
    assert.deepEqual(routes(event), fabric);
    assert.deepEqual(routes(event, { FABRIC_CI_X64: "" }), [arm, arm, hosted[2], arm]);
    assert.deepEqual(routes(event, { FABRIC_CI_ARM64: "false" }), [hosted[0], hosted[1], x64, hosted[3]]);
    assert.deepEqual(routes(event, { FABRIC_CI_X64_READY: expired }), [arm, arm, hosted[2], arm]);
    assert.deepEqual(routes(event, { FABRIC_CI_ARM64_READY: expired }), [hosted[0], hosted[1], x64, hosted[3]]);
    assert.deepEqual(routes(event, { FABRIC_CI_ARM64_READY: "", FABRIC_CI_X64_READY: "{}" }), hosted);
    assert.deepEqual(routes({ ...event, run_attempt: "2" }), hosted);
    assert.deepEqual(routes({ ...event, actor_id: "2" }), hosted);
    assert.deepEqual(routes({ ...event, triggering_actor: "other" }), hosted);
  }
  for (const event of [
    pull({ user: { id: 2 } }), pull({ head: { repo: { id: 11 } } }), pull({ updated_at: iso }),
    pull({ updated_at: null }), push(unix), push(null), { ...push(), ref: "refs/heads/feature" }, manual,
  ]) assert.deepEqual(routes(event), hosted, JSON.stringify(event));
  assert.deepEqual(routes(manual, {}, { use_fabric: true }), fabric);
  assert.deepEqual(routes({ ...manual, ref: "refs/heads/feature" }, {}, { use_fabric: true }), hosted);
  assert.deepEqual(routes(manual, { FABRIC_CI_X64_READY: "{}" }, { use_fabric: true }), [arm, arm, hosted[2], arm]);
});

test("Fabric CI keeps publishing hosted and installs Chromium without sudo on both guest architectures", () => {
  const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
  const job = name => workflow.split("\n  " + name + ":\n")[1].split(/\n  \w+:\n/)[0];
  for (const name of ["checks", "kernel", "smoke"]) {
    assert.match(job(name), /timeout-minutes: 360/);
    assert.doesNotMatch(job(name), /id-token:|secrets\.|contents: write/);
  }
  const { smoke } = parse(workflow).jobs;
  for (const matrix of smoke.strategy.matrix.include) {
    assert.equal(matrix.arch, matrix.runner === "ubuntu-24.04" ? "x86_64" : "aarch64");
    for (const environment of ["github-hosted", "self-hosted"]) {
      const runs = smoke.steps.filter(step => step.run && (!step.if || evaluate(step.if, { runner: { environment }, matrix }))).map(step => step.run);
      const chromium = runs.filter(run => run.includes("playwright install"));
      const guest = environment === "self-hosted";
      const browser = guest || matrix.runner === "ubuntu-24.04";
      assert.deepEqual(chromium, browser ? [`npm exec -- playwright install ${guest ? "--only-shell" : "--with-deps"} chromium`] : []);
      assert.equal(runs.includes("npm run test:demos"), browser);
    }
  }
  assert.match(job("kernel"), /FABRIC_KERNEL_GUEST: .*runner\.environment == 'self-hosted'/);
  assert.match(job("kernel"), /key: kernel-pair-arm64-\$\{\{ runner\.environment \}\}-/);
  assert.match(job("kernel"), /hashFiles\(.*build-kernel-body\.sh.*native\/actions\/Dockerfile/);
  for (const name of ["preview", "release"]) {
    assert.match(job(name), /runs-on: ubuntu-26\.04/);
    assert.doesNotMatch(job(name), /fabric-ci-|\*ci-runner/);
  }
  for (const name of ["checks", "smoke"]) {
    assert.match(job(name), /needs: kernel[\s\S]*download-artifact@[0-9a-f]{40}[\s\S]*npm run build[\s\S]*run: umask 022 && npm test/);
  }
});

test("the image pins GitHub's runner and drops CI privileges before runner registration", () => {
  const image = readFileSync(new URL("../native/actions/Dockerfile", import.meta.url), "utf8");
  const setup = readFileSync(new URL("../native/actions/start-ci.sh", import.meta.url), "utf8");
  assert.match(image, /FROM ghcr\.io\/actions\/actions-runner:[0-9.]+@sha256:[a-f0-9]{64} AS base/);
  assert.match(image, /amd64 .*gcc-aarch64-linux-gnu libc6-dev-arm64-cross/, "x64 builds the ARM64 Span shims without Docker");
  assert.match(setup, /fabric-work[\s\S]+mount --bind [^\n]+ \/tmp[\s\S]+umount \/mnt/);
  assert.match(setup, /exec setpriv --reuid=runner --regid=runner .*--no-new-privs --bounding-set=-all/);
  assert.doesNotMatch(image + setup, /docker\.sock/);
});

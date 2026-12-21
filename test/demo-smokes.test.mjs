import "./private-home.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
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

test("closing a pull request cancels its branch's unfinished CI runs", () => {
  const workflow = readFileSync(new URL("../.github/workflows/cancel-closed-pr.yml", import.meta.url), "utf8");
  assert.match(workflow, /^  pull_request:\n    types: \[closed\]$/m);
  assert.match(workflow, /^  actions: write$/m);
  assert.match(workflow, /head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /status=\$status/);
  assert.match(workflow, /actions\/runs\/\$id\/cancel/);
  assert.match(workflow, /"\$id" = "\$SELF"/);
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
  for (const name of ["checks", "kernel", "smoke", "linux-helpers"]) {
    const job = workflow.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, "m"))?.[1];
    assert.ok(job, `the ${name} job exists`);
    const guard = name === "smoke" ? "!cancelled() && needs.kernel.outputs.wasm == 'success'" : "!cancelled()";
    assert.equal(job.match(/^    if: (.+)$/m)?.[1], "${{ " + guard + " }}", `the ${name} job is not filtered by PR activity`);
  }
});

test("Linux checks run the VZ network tests with the race detector", () => {
  const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
  const checks = workflow.match(/^  checks:\n((?:    .*\n|\n)*)/m)?.[1];
  assert.match(checks, /needs\.route\.outputs\.checks/);
  assert.match(checks, /working-directory: native\/vz\/network\n        run: go test -race \.\/\.\.\.$/m);
});

test("the canary builds, boots and verifies the same packages it publishes", () => {
  const workflow = readFileSync(new URL("../.github/workflows/unkernel.yml", import.meta.url), "utf8");
  const preview = workflow.split("\n  preview:\n")[1];
  const reuse = workflow.split("\n  mac-reuse:\n")[1].split("\n  mac-helper:\n")[0];
  assert.match(reuse, /permissions:\n +contents: read\n +actions: read/);
  assert.match(reuse, /hit: .*steps\.upload\.outcome == 'success'/);
  assert.match(reuse, /node scripts\/fleet-ci\/mac-helper\.mjs\n +- id: upload\n +if: steps\.restore\.outputs\.hit == 'true'[\s\S]+name: native-darwin-arm64\n/);
  const mac = workflow.split("\n  mac-helper:\n")[1].split("\n  linux-helpers:\n")[0];
  assert.match(mac, /build-native\.mjs --helpers-only native-assets\/darwin-arm64\n[\s\S]*name: .*github\.event_name == 'push' && needs\.mac-reuse\.outputs\.key/);
  assert.match(workflow, /linux-helpers:\n[\s\S]*?build-native-notices\.mjs native-assets\n[\s\S]*?name: native-linux-arm64\n/);
  assert.match(workflow, /linux-helpers:\n[\s\S]*?needs\.route\.outputs\.helpers[\s\S]*libibverbs-dev librdmacm-dev\n[\s\S]*build-native\.mjs --helpers-only native-assets\/linux-arm64\n[\s\S]*?name: native-linux-arm64\n/);
  const image = workflow.match(/^  image:\n((?:    .*\n|\n)*)/m)?.[1];
  assert.deepEqual([...image.matchAll(/- variant: (\S+)\n\s+runner: (\S+)/g)].map(([, variant, runner]) => [variant, /-arm$/.test(runner)]),
    [["arm64", true], ["arm64-64k", true], ["x86_64", false]]);
  assert.match(image, /NATIVE_VM_IMAGE_DIR="\$PWD\/native-assets\/images\/\$VARIANT" scripts\/build-native-vm-image\.sh "\$VARIANT"/);
  assert.match(image, /name: native-image-\$\{\{ matrix\.variant \}\}\n\s+path: native-assets\n/);
  assert.match(preview, /needs: \[kernel, mac-reuse, mac-helper, linux-helpers, image\]/);
  for (const job of ["kernel", "linux-helpers", "image", "mac-reuse"]) assert.ok(preview.includes("needs." + job + ".result == 'success'"));
  assert.match(preview, /needs\.mac-helper\.result == 'success' \|\|\s+\(needs\.mac-helper\.result == 'skipped' && needs\.mac-reuse\.outputs\.hit == 'true'\)/);
  assert.match(preview, /FABRIC_NATIVE_ASSETS: native-assets[\s\S]*pattern: native-\*\n\s+path: native-assets\n\s+merge-multiple: true[\s\S]*npm run test:preview/);
  assert.match(preview, /npm install --global --ignore-scripts --prefix "\$PWD" --no-audit --no-fund "\$cli"\n\s+test -f \S*@fabric\/native-linux-x64\/native-vm\/x86_64\/bzImage/);
  assert.match(preview, /npm run build[\s\S]*npm run test:preview[\s\S]*pack\.mjs preview --preview[\s\S]*pkg-pr-new publish/);
  assert.match(preview, /sha256sum --check[\s\S]*npm install --global[\s\S]*fabric doctor[\s\S]*fabric run --preset portable/);
  // fabric update reads the signed checksums from the preview's release only after the canary passes.
  assert.match(preview, /fabric run --preset portable[\s\S]*gh release create "\$tag"[\s\S]*gh release upload "\$tag" --clobber preview\/SHA256SUMS preview\/SHA256SUMS\.sigstore\.json/);
  assert.match(preview, /tag="preview-\$GITHUB_SHA"/);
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
  const early = ["✖ failing tests:", "test at update.test.mjs:4", "✖ update", "  AssertionError: staging still exists", ...passing];
  assert.match(gateFailureReport(early.join("\n")), /AssertionError: staging still exists/);
  // A step that failed without a failed test line, such as a build, still shows where it stopped.
  assert.deepEqual(gateFailureReport("compiling\nerror: no such file").split("\n"), ["compiling", "error: no such file"]);
});

test("the span smoke leaves the backend to openSpan, which runs native members only where the agent can", () => {
  // The span agent is Linux ARM64. On 2026-12-10 the smoke pinned native-vm on any host whose native probe passed, x64 included.
  const smoke = readFileSync(new URL("span/smoke.mjs", demos), "utf8");
  assert.doesNotMatch(smoke, /\bBACKEND\b|checkNative/);
});

import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mainModule } from "../src/build-dir.ts";
import { projectConfig, resolveProjectProfile } from "../src/project-profile.ts";
import { hostArchitecture, parseGuestArguments, parseRunArgs } from "../src/run.ts";
import { parseRunPlan } from "../src/sdk-task-plan.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fabric-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const cli = (command, ...args) => spawnSync(process.execPath, [mainModule, command, "--dry-run", "--json", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, FABRIC_HOME: join(root, "state"), PATH: "" },
  });
  function plan(command, ...args) {
    const result = cli(command, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { root, cwd, cli, plan };
}

test("a leading separator requires explicit project access and preserves program arguments", async t => {
  const { cli, plan, root } = await fixture(t);
  for (const placement of [[], ["--on", "beta"], ["--distributed"], ["--local"], ["--preset", "fleet"], ["--image", "custom:tools"], ["--root", "root.tar"]]) {
    const refused = cli("run", ...placement, "--", "npm", "test");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--project .*--no-project/);
    assert.equal(refused.stdout, "");
  }
  for (const access of [["--project", "."], ["--no-project"]]) {
    const args = ["npm", "test", "--", "--runInBand"];
    assert.deepEqual(plan("run", ...access, "--", ...args), plan("run", ...access, ...args));
  }
  assert.deepEqual(await readdir(root), ["project"]);
});

test("project plans select a toolchain without pulling images or executing project code", async t => {
  const { root, cwd, plan } = await fixture(t);
  for (const [tool, image] of [
    ["npm", "node:24-bookworm"], ["pnpm", "node:24-bookworm"], ["yarn", "node:24-bookworm"],
    ["bun", "oven/bun:1"], ["cargo", "rust:1-bookworm"], ["go", "golang:1-bookworm"],
    ["python3", "python:3.13-bookworm"], ["make", "buildpack-deps:bookworm"], ["sh", "stock Linux"],
  ]) {
    const preview = plan("run", tool, "test", "--secret-argument");
    assert.equal(preview.filesystem, image, tool);
    assert.equal(preview.program, tool);
    assert.equal(preview.network, "isolated");
    assert.doesNotMatch(JSON.stringify(preview), /secret-argument/);
  }
  assert.equal(plan("run", "--image", "custom:tools", "cargo", "build").filesystem, "custom:tools");
  assert.equal(plan("run", "--no-project", "cargo", "build").filesystem, "stock Linux");
  assert.equal(plan("run", "--preset", "portable", "--project", ".", "npm", "test").filesystem, "stock Linux");
  const install = plan("run", "--network", "direct", "npm", "install");
  assert.deepEqual([install.mode, install.network, install.filesystem], ["local", "direct", "node:24-bookworm"]);
  assert.equal(plan("run", "--network", "direct", "sh").mode, "portable");
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual(await readdir(root), ["project"]);
});

test("mounting only the files keeps a task independent of checkout settings and tool inference", async t => {
  const { cwd, cli, plan } = await fixture(t);
  const config = join(cwd, "fabric.ts");
  await writeFile(config, `export const project = {
  image: "team:local",
  cpus: 64,
} as const;
`);
  const profiles = plan("run", "--project", ".", "npm", "test");
  assert.equal(profiles.filesystem, "team:local");
  assert.equal(profiles.requested.cpus, 64);
  const command = ["--no-profile", "--project", ".", "--requires", "wasm", "--", "npm", "test"];
  const plain = plan("run", ...command);
  assert.equal(plain.filesystem, "stock Linux");
  assert.equal(plain.requested.cpus, undefined);
  assert.equal(plain.files[0].at, "/workspace");
  await writeFile(config, "export const project = { image: process.env.IMAGE };");
  assert.deepEqual(plan("run", ...command), plain);
  assert.equal(cli("run", "--no-profile", "--placement", "project", "npm").status, 2);
  assert.equal(cli("prepare", "--no-profile", "--project", ".", "npm").status, 2);
});

test("fleet and Span allow time to stage roots and images unless a deadline is explicit", () => {
  for (const placement of [["--preset", "fleet"], ["--on", "worker"], ["--distributed"]]) {
    for (const project of [["--project", "."], ["--no-project"]]) {
      const parse = (...args) => parseRunArgs([...placement, ...project, ...args, "--", "sh"]).deadlineMs;
      assert.equal(parse(), 60_000);
      for (const runtime of [["--root", "dev.tar"], ["--image", "dev:latest"]]) {
        assert.equal(parse(...runtime), 900_000);
        assert.equal(parse(...runtime, "--deadline", "3s"), 3000);
      }
    }
  }
  assert.equal(parseGuestArguments({ root: "dev.tar" }, "fleet", ["sh"]).deadlineMs, 900_000);
});

test("only a project that can select an image defers the platform requirement", () => {
  const platform = "linux/arm64";
  const command = parseRunArgs(["--preset", "fleet", "--platform", platform, "node"]);
  assert.equal(command.architecture, "arm64");
  assert.equal(command.project, ".");
  for (const flags of [["--no-project"], ["--preset", "portable", "--project", "."], ["--"]]) {
    assert.throws(() => parseRunArgs(["--platform", platform, ...flags, "node"]), /--platform selects/);
  }
  assert.throws(() => parseGuestArguments({ platform }, "fleet", ["node"]), /--platform selects/);
  assert.throws(() => parseRunArgs(["--root", "", "--platform", platform, "sh"]), /--root needs/);
  assert.throws(() => parseRunArgs(["--platform", "arm64", "node"]), /--platform needs/);
});

test("run and prepare validate --platform against the effective project image", async t => {
  const { cwd, cli, plan } = await fixture(t);
  const flags = ["--preset", "fleet", "--project", ".", "--platform", "linux/arm64", "--network", "isolated"];
  const image = "sha256:" + "a".repeat(64);
  const path = join(cwd, "fabric.ts");
  await writeFile(path, `export const project = {
  image: ${JSON.stringify(image)},
  cpus: 2,
  memoryMiB: 1024,
  prepare: ["npm", "install", "--offline"],
} as const;
`);
  for (const action of ["run", "prepare"]) {
    const configured = plan(action, ...flags, "node");
    assert.equal(configured.filesystem, image);
    assert.deepEqual(configured.requested, { cpus: 2, memoryMiB: 1024 });
    assert.equal(configured.network, "isolated");
    assert.doesNotMatch(JSON.stringify(configured), /--offline/);
  }
  await rm(path);
  await writeFile(join(cwd, "package.json"), "{}");
  for (const action of ["run", "prepare"]) assert.equal(plan(action, ...flags, "node").filesystem, "node:24-bookworm");
  await writeFile(path, `export const project = {
  prepare: ["sh", "install"],
} as const;
`);
  for (const action of ["run", "prepare"]) {
    const refused = cli(action, ...flags, "sh");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--platform selects the platform/);
  }
});

test("project placement is opt-in and preserves the selected providers in run and prepare plans", async t => {
  const { root, cwd, plan, cli } = await fixture(t);
  const select = ["--placement", "project"];
  const missing = cli("run", ...select, "node");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /placement in fabric\.ts/);
  const members = ["beta", "SHA256:" + "a".repeat(64)];
  for (const [placement, mode, target, providers] of [
    ["fleet", "fleet", "fleet"], [{ on: "alpha" }, "fleet", "alpha"], [{ span: members }, "span", "span", members],
  ]) {
    const placementSource = JSON.stringify(placement);
    await writeFile(join(cwd, "fabric.ts"), `export const project = {
  placement: ${placementSource},
  prepare: ["npm", "ci"],
} as const;
`);
    assert.deepEqual((await projectConfig(cwd)).placement, placement);
    for (const action of ["run", "prepare"]) {
      const local = plan(action, "node");
      assert.deepEqual([local.mode, local.placement, local.members, local.network], ["local", "local", undefined, "isolated"]);
      const chosen = plan(action, ...select, "--platform", "linux/arm64", "node");
      assert.deepEqual(parseRunPlan(JSON.stringify(chosen)), chosen);
      assert.deepEqual([chosen.mode, chosen.placement, chosen.members, chosen.network], [mode, target, providers, "isolated"]);
      // One fleet guest runs on a copy. Spans and preparation keep the live, writable directory.
      const copied = action === "run" && mode === "fleet";
      assert.deepEqual(chosen.files, local.files.map(file => copied ? { ...file, mode: "copy" } : file));
    }
  }
  const pinned = plan("run", "--on", "override", "node");
  assert.deepEqual([pinned.mode, pinned.placement, pinned.members], ["fleet", "override", undefined]);
  assert.deepEqual(await readdir(root), ["project"]);
});

test("a single fleet guest previews a private copy of the project unless --live keeps the writable mount", async t => {
  const { root, cwd, plan, cli } = await fixture(t);
  const access = preview => preview.files.map(file => `${file.at} ${file.mode}`);
  assert.deepEqual(access(plan("run", "--on", "beta", "sh", "-c", "true")), ["/workspace copy"]);
  assert.deepEqual(access(plan("run", "--preset", "fleet", "--output", "dist/app.js", "sh", "-c", "true")), ["/workspace copy"]);
  assert.match(plan("run", "--on", "beta", "sh", "-c", "true").reason, /copy of the project on its own disk/);
  assert.deepEqual(access(plan("run", "--on", "beta", "--live", "sh", "-c", "true")), ["/workspace rw"]);
  assert.deepEqual(access(plan("run", "--distributed", "sh", "-c", "true")), ["/workspace rw"]);
  assert.deepEqual(access(plan("run", "--local", "sh", "-c", "true")), ["/workspace rw"]);
  await writeFile(join(cwd, "package.json"), "{}\n");
  assert.deepEqual(access(plan("prepare", "--on", "beta", "npm")), ["/workspace rw"]);
  for (const [args, refusal] of [
    [["--local", "--output", "out.txt"], /--output needs a project copy/],
    [["--on", "beta", "--live", "--output", "out.txt"], /Remove --live/],
    [["--no-project", "--live"], /--live needs a project/],
    [["--on", "beta", "--output", "../out.txt"], /--output needs a relative file path/],
  ]) {
    const refused = cli("run", ...args, "sh", "-c", "true");
    assert.equal(refused.status, 2, refused.stdout);
    assert.match(refused.stderr, refusal);
  }
  assert.deepEqual(await readdir(root), ["project"]);
  assert.deepEqual(await readdir(cwd), ["package.json"]);
});

test("an ordinary plan shows write destinations and time limits without staging a job", async t => {
  const { root, cwd, plan } = await fixture(t);
  await mkdir(join(cwd, ".git"));
  const copied = plan("run", "--preset", "fleet", "--image", "invalid.invalid/ci:no-pull", "--platform", "linux/amd64",
    "--timeout", "4m", "--deadline", "7s", "--output", "dist/app.js", "--env", "BUILD_TOKEN=private-value", "sh", "-c", "private-argument");
  assert.equal(copied.access, "copy");
  assert.deepEqual(copied.files.map(({ at, mode }) => [at, mode]), [["/workspace", "copy"], ["/workspace/.git", "ro"]]);
  assert.deepEqual(copied.outputs, ["dist/app.js"]);
  assert.equal(copied.platform, "linux/amd64");
  assert.equal(copied.timeoutMs, 240_000);
  assert.equal(copied.deadlineMs, 7000);
  assert.equal(copied.verification, "unchecked");
  assert.equal(copied.eligibility, undefined);
  assert.doesNotMatch(JSON.stringify(copied), /private-value|private-argument/);

  const live = plan("run", "--preset", "fleet", "--live", "sh");
  assert.equal(live.access, "rw");
  assert.deepEqual(live.files.map(({ at, mode }) => [at, mode]), [["/workspace", "rw"]]);
  const unavailable = plan("run", "--preset", "fleet", "--no-project", "--check-providers", "sh");
  assert.equal(unavailable.access, "none");
  assert.equal(unavailable.verification, "unavailable");
  assert.deepEqual(unavailable.eligibility, []);
  assert.match(unavailable.warnings.join(" "), /No running Fabric provider/);
  assert.deepEqual(parseRunPlan(JSON.stringify(unavailable)), unavailable);
  assert.throws(() => parseRunArgs(["--check-providers", "--preset", "fleet", "sh"]), /requires --dry-run/);
  assert.deepEqual(await readdir(root), ["project"]);
});

test("project placement refuses conflicting or missing project access and ambiguous provider selections", async t => {
  const { cwd } = await fixture(t);
  const select = (...args) => parseRunArgs(["--placement", "project", ...args, "node"]);
  for (const flags of [["--on", "alpha"], ["--preset", "fleet"], ["--local"], ["--auto"], ["--distributed"]]) {
    assert.throws(() => select(...flags), /Choose one/);
  }
  assert.throws(() => select("--no-project"), /needs a project/);
  assert.throws(() => select("--"), /--project .*--no-project/);
  assert.throws(() => select("--project", ".", "--mount", ".:/work"), /live local directory mount/);
  assert.throws(() => parseRunArgs(["--placement", "other", "node"]), /--placement project/);
  for (const placement of [null, {}, { on: "" }, { on: "bad name" }, { on: "alpha", network: "direct" },
    { on: "alpha", span: ["alpha", "beta"] }, { span: ["alpha"] }, { span: ["alpha", "alpha"] },
    { span: ["alpha", 2] }, { span: ["alpha", "SHA256:bad"] }]) {
    await writeFile(join(cwd, "fabric.ts"), `export const project = {
  placement: ${JSON.stringify(placement)},
} as const;
`);
    await assert.rejects(projectConfig(cwd), /fabric\.ts placement/);
  }
});

test("project auto is opt-in and previews a local fallback without touching the project or Fabric home", async t => {
  const { root, cwd, cli, plan } = await fixture(t);
  await writeFile(join(cwd, "fabric.ts"), `export const project = {
  placement: "auto",
  cache: true,
  cpus: 3,
  prepare: ["sh", "-c", "touch private-preparation"],
} as const;
throw new Error("fabric.ts must stay inert");
`);
  const auto = ["--placement", "project"];
  for (const action of ["run", "prepare"]) {
    const local = plan(action, "sh");
    const fallback = plan(action, ...auto, "--cpus", "4", "sh");
    assert.deepEqual(parseRunPlan(JSON.stringify(fallback)), fallback);
    assert.equal(local.mode, "local");
    assert.doesNotMatch(local.reason, /fabric\.ts|No local provider/);
    assert.deepEqual([fallback.mode, fallback.placement, fallback.members], ["local", "local", undefined]);
    assert.match(fallback.reason, /No local provider.*Using placement from fabric\.ts/);
    assert.deepEqual(fallback.files, local.files);
    assert.deepEqual(fallback.requested, { cpus: 4 });
    assert.doesNotMatch(JSON.stringify(fallback), /private-preparation/);
    assert.equal(plan(action, "--on", "override", "sh").placement, "override");
    for (const flags of [["--mount", "export:/mnt"], ["--deadline", "30s"], ["--network", "direct"]]) {
      const denied = cli(action, ...auto, "--project", ".", ...flags, "sh");
      assert.equal(denied.status, 2);
      assert.match(denied.stderr, /Use explicit placement/);
    }
    const foreign = hostArchitecture === "arm64" ? "linux/amd64" : "linux/arm64";
    const platform = cli(action, ...auto, "--image", "example:tools", "--platform", foreign, "sh");
    assert.equal(platform.status, 2);
    assert.match(platform.stderr, /A local native VM runs linux\//);
    assert.ok(platform.stderr.includes(foreign));
  }
  assert.deepEqual(await readdir(cwd), ["fabric.ts"]);
  assert.deepEqual(await readdir(root), ["project"]);
});

test("prepare chooses the declared package manager or a unique lockfile and keeps its cache for later runs", async t => {
  const { cwd, plan } = await fixture(t);
  const prepare = () => resolveProjectProfile(cwd, ["node"], "prepare", false);
  await writeFile(join(cwd, "package.json"), "{}");
  await writeFile(join(cwd, "pnpm-lock.yaml"), "");
  const setup = await prepare();
  assert.deepEqual(setup.argv, ["corepack", "pnpm", "install", "--frozen-lockfile"]);
  assert.equal(plan("prepare", "node").program, "pnpm");
  const run = await resolveProjectProfile(cwd, ["pnpm", "build", "--", "--flag"], "run", false);
  assert.deepEqual(run.argv, ["corepack", "pnpm", "build", "--", "--flag"]);
  assert.equal(run.env.COREPACK_HOME, setup.env.COREPACK_HOME);
  assert.match(run.env.COREPACK_HOME, /^\/workspace\//);
  await writeFile(join(cwd, "package-lock.json"), "{}");
  await assert.rejects(prepare(), /Multiple lockfiles/);
  await writeFile(join(cwd, "package.json"), '{"packageManager":"npm@11.0.0"}');
  assert.deepEqual((await prepare()).argv, ["npm", "ci"]);
  assert.deepEqual((await resolveProjectProfile(cwd, ["pnpm", "test"], "run", true)).argv, ["pnpm", "test"]);
});

test("preparation uses locked Rust sources and a project-local Go module cache", async t => {
  const { cwd } = await fixture(t);
  for (const file of ["Cargo.toml", "Cargo.lock", "go.mod"]) await writeFile(join(cwd, file), "");
  for (const [tool, command, cache] of [
    ["go", ["go", "mod", "download"], "GOMODCACHE"],
    ["cargo", ["cargo", "fetch", "--locked"], "CARGO_HOME"],
  ]) {
    const setup = await resolveProjectProfile(cwd, [tool], "prepare", false);
    const run = await resolveProjectProfile(cwd, [tool, "build"], "run", false);
    assert.deepEqual(setup.argv, command);
    assert.match(setup.env[cache], /^\/workspace\//);
    assert.deepEqual(run.env, setup.env);
  }
});

test("project configuration refuses repeated keys, unsupported fields and links", async t => {
  const { cwd, root } = await fixture(t);
  const path = join(cwd, "fabric.ts");
  const resolve = () => resolveProjectProfile(cwd, ["sh"], "run", false);
  for (const source of [
    "export const project = { cpus: 1, cpus: 2 } as const;",
    "export const project = { prepare: [] } as const;",
    "export const project = { cpus: 0 } as const;",
    "export const project = { memoryMiB: 63 } as const;",
    'export const project = { image: "a b" } as const;',
  ]) {
    await writeFile(path, source);
    await assert.rejects(resolve(), /fabric\.ts/);
  }
  await rm(path);
  await writeFile(join(root, "outside"), 'export const project = { image: "outside" } as const;');
  await symlink(join(root, "outside"), path);
  await assert.rejects(resolve(), /fabric\.ts/);
});

test("project configuration is inert until prepare, and CLI resources override the project", async t => {
  const { cwd, plan, cli } = await fixture(t);
  await writeFile(join(cwd, "fabric.ts"), `export const project = {
  image: "team:dev",
  cpus: 3,
  memoryMiB: 768,
  prepare: ["sh", "-ec", "touch private-preparation"],
} as const;
`);
  const run = plan("run", "--cpus", "2", "npm", "test");
  assert.equal(run.filesystem, "team:dev");
  assert.deepEqual(run.requested, { cpus: 2, memoryMiB: 768 });
  assert.equal(run.program, "npm");
  assert.equal(plan("run", "--image", "explicit:dev", "npm", "test").filesystem, "explicit:dev");
  const prepare = plan("prepare", "npm");
  assert.equal(prepare.program, "sh");
  assert.equal(prepare.network, "isolated");
  assert.equal(prepare.filesystem, "team:dev");
  assert.doesNotMatch(JSON.stringify([run, prepare]), /private-preparation/);
  assert.deepEqual(await readdir(cwd), ["fabric.ts"]);
  const limit = "private-preparation".padEnd(65_536, "x");
  for (const [command, status] of [[["sh", "-c", limit], 0], [["sh", "-c", limit + "x"], 2], [[limit + "x"], 2]]) {
    await writeFile(join(cwd, "fabric.ts"), `export const project = { prepare: ${JSON.stringify(command)} } as const;\n`);
    const fleet = cli("prepare", "--preset", "fleet", "npm");
    assert.equal(fleet.status, status, fleet.stderr);
    assert.doesNotMatch(fleet.stderr + fleet.stdout, /private-preparation/);
    if (status) {
      assert.equal(fleet.stdout, "");
      assert.match(fleet.stderr, command.length > 1
        ? /Argument 2 of prepare in fabric\.ts is 65537 .*limit is 65536/ : /Executable path of prepare in fabric\.ts is 65537 /);
      assert.doesNotMatch(fleet.stderr, /--stdin|--input/);
    }
    assert.equal(cli("prepare", "--local", "npm").status, 0);
  }
  await writeFile(join(cwd, "fabric.ts"), 'export const project = { network: "direct" } as const;');
  const refused = cli("run", "npm", "test");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /fabric\.ts/);
});

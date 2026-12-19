import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test from "node:test";
import { tar } from "../../../test/root-tar.mjs";
import { mainModule as bin } from "../src/build-dir.ts";
import { buildCalls, fakeDocker, gitRepository, hostPlatform, trackedFiles } from "./support/fake-docker.mjs";

const foreignPlatform = hostPlatform === "linux/arm64" ? "linux/amd64" : "linux/arm64";

async function fixture(t, config) {
  const fake = await fakeDocker(t, config);
  const recipes = join(fake.directory, "recipes");
  await mkdir(recipes);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const cli = (args, { cwd = fake.directory } = {}) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env: { ...env, ...fake.env } });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };
  const recipe = async (source, name = "recipe.mjs") => {
    const file = join(recipes, name);
    await writeFile(file, source);
    return file;
  };
  const clean = async () => {
    assert.deepEqual(fake.containers(), [], "no container is left");
    assert.deepEqual(existsSync(fake.staging) ? await readdir(fake.staging) : [], [], "staging is empty");
  };
  return { ...fake, recipes, cli, recipe, clean };
}

const simple = `export default { from: "ghcr.io/example/runner:1.0", setup: async image => { await image.exec(["echo", "one"]); } };\n`;

test("fabric image build saves the tar and prints its path, digest, size and a ready run line", async t => {
  const f = await fixture(t, { rules: [{ prefix: ["echo", "one"], stdout: "one\n" }] });
  const repository = await gitRepository(t, f.directory);
  const file = await f.recipe(`export default {
    from: "ghcr.io/example/runner:1.0",
    inputs: { project: ${JSON.stringify(`../${basename(repository)}`)} },
    setup: async image => { await image.exec(["echo", "one"]); await image.install("git"); },
  };\n`);
  const result = f.cli(["image", "build", file, "--out", f.out]);
  assert.equal(result.status, 0, result.stderr);
  const saved = await readFile(f.out);
  const sha256 = createHash("sha256").update(saved).digest("hex");
  assert.ok(result.stdout.includes(f.out), result.stdout);
  assert.ok(result.stdout.includes(sha256), result.stdout);
  assert.match(result.stdout, new RegExp(`\\b${saved.length} bytes\\b`));
  const line = result.stdout.split("\n").find(entry => /fabric run --root/.test(entry));
  assert.ok(line, `a ready run line: ${result.stdout}`);
  assert.ok(line.includes(`--root ${f.out}`));
  assert.match(line, /--user runner\b/);
  assert.match(line, /--cwd \/home\/runner\b/);
  const copy = (await f.calls()).find(call => call.args[0] === "cp");
  assert.deepEqual(Object.keys(copy.copied).sort(), trackedFiles, "an input path is resolved from the recipe's directory");
  assert.deepEqual(await readdir(f.outDir), ["image.tar"]);
  await f.clean();
});

// The spec says the run line carries --user, --cwd and --env from the base image's config when they are set.
test("the printed run line carries the base image's environment", async t => {
  const f = await fixture(t);
  const file = await f.recipe(`export default { from: "base:1" };`);
  const result = f.cli(["image", "build", file, "--out", f.out]);
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split("\n").find(entry => /fabric run --root/.test(entry));
  assert.match(line, /--env IMAGE_FLAG=1\b/, line);
});

test("--json prints the built image alone on stdout, whatever setup printed", async t => {
  const f = await fixture(t, { rules: [{ prefix: ["echo", "one"], stdout: "one\n", stderr: "diagnostic\n" }] });
  const file = await f.recipe(simple);
  const result = f.cli(["image", "build", file, "--out", f.out, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const saved = await readFile(f.out);
  const built = JSON.parse(result.stdout);
  assert.deepEqual(built, {
    archive: f.out, sha256: createHash("sha256").update(saved).digest("hex"), bytes: saved.length, platform: hostPlatform,
    base: { reference: "ghcr.io/example/runner:1.0", identity: `sha256:${"c".repeat(64)}` },
    user: "runner", cwd: "/home/runner", env: { PATH: "/usr/local/bin:/usr/bin:/bin", IMAGE_FLAG: "1" }, command: ["/entry", "--serve"],
  });
  assert.equal(result.stdout.trim().split("\n").length, 1);
  await f.clean();
});

test("a recipe's default export can be an object, a function or an async function, and --platform overrides its platform", async t => {
  const f = await fixture(t);
  const shapes = {
    object: `export default { from: "base:1" };`,
    sync: `export default () => ({ from: "base:1" });`,
    async: `export default async () => { await new Promise(resolve => setImmediate(resolve)); return { from: "base:1" }; };`,
  };
  for (const [kind, source] of Object.entries(shapes)) {
    const file = await f.recipe(source, `${kind}.mjs`);
    const out = join(f.outDir, `${kind}.tar`);
    const result = f.cli(["image", "build", file, "--out", out, "--json"]);
    assert.equal(result.status, 0, `${kind}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).archive, out);
    assert.equal(existsSync(out), true);
  }
  const pinned = await f.recipe(`export default { from: "base:1", platform: ${JSON.stringify(hostPlatform)} };`, "pinned.mjs");
  const out = join(f.outDir, "foreign.tar");
  const result = f.cli(["image", "build", pinned, "--out", out, "--platform", foreignPlatform, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).platform, foreignPlatform);
  const runs = (await f.calls()).filter(call => call.args[0] === "run");
  assert.equal(runs.at(-1).args[runs.at(-1).args.indexOf("--platform") + 1], foreignPlatform);
  await f.clean();
});

test("a recipe that cannot be used is a usage error and starts no docker command", async t => {
  const f = await fixture(t);
  const out = f.out;
  const cases = {
    "a syntax error": await f.recipe("export default { from: ;\n", "syntax.mjs"),
    "no default export": await f.recipe(`export const recipe = { from: "base:1" };`, "named.mjs"),
    "a default export that is not a recipe": await f.recipe("export default 42;", "number.mjs"),
    "a function that returns nothing": await f.recipe("export default () => undefined;", "nothing.mjs"),
    "a file that does not exist": join(f.recipes, "missing.mjs"),
  };
  for (const [label, file] of Object.entries(cases)) {
    const result = f.cli(["image", "build", file, "--out", out]);
    assert.equal(result.status, 2, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, "", label);
    assert.match(result.stderr, /^fabric: .*(recipe|default export)/mi, label);
  }
  const good = await f.recipe(simple);
  for (const [label, args] of Object.entries({
    "no --out": ["image", "build", good],
    "no recipe": ["image", "build", "--out", out],
    "two recipes": ["image", "build", good, good, "--out", out],
    "an unknown platform": ["image", "build", good, "--out", out, "--platform", "arm64"],
    "an unknown subcommand": ["image", "bake", good, "--out", out],
  })) {
    const result = f.cli(args);
    assert.equal(result.status, 2, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, "", label);
  }
  assert.deepEqual(await f.calls(), [], "no docker command ran");
  assert.deepEqual(await readdir(f.outDir), []);
});

test("a recipe whose setup fails exits 1 with the command's error and leaves nothing at out", async t => {
  const f = await fixture(t, { rules: [{ prefix: ["compile"], exitCode: 9, stderr: "compiler said no\n" }] });
  const file = await f.recipe(`export default { from: "base:1", setup: image => image.exec(["compile", "--release"]) };`);
  const result = f.cli(["image", "build", file, "--out", f.out]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^fabric: .*compile --release/m);
  assert.match(result.stderr, /compiler said no/);
  assert.deepEqual(await readdir(f.outDir), []);
  assert.equal(buildCalls(await f.calls()).at(-1).args[0], "rm");
  await f.clean();

  const bad = await f.recipe(`export default { from: "base:1", setup: image => image.install("--yes") };`, "bad.mjs");
  const refused = f.cli(["image", "build", bad, "--out", f.out]);
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, "");
  assert.deepEqual(await readdir(f.outDir), []);
  await f.clean();
});

test("an existing out is refused before docker runs unless --replace is given", async t => {
  const f = await fixture(t);
  const file = await f.recipe(simple);
  await writeFile(f.out, "old archive");
  const refused = f.cli(["image", "build", file, "--out", f.out]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /already exists/);
  assert.match(refused.stderr, /--replace/);
  assert.deepEqual(await f.calls(), []);
  assert.equal(await readFile(f.out, "utf8"), "old archive");

  const replaced = f.cli(["image", "build", file, "--out", f.out, "--replace", "--json"]);
  assert.equal(replaced.status, 0, replaced.stderr);
  const saved = await readFile(f.out);
  assert.notEqual(saved.toString(), "old archive");
  assert.equal(JSON.parse(replaced.stdout).sha256, createHash("sha256").update(saved).digest("hex"));
  assert.deepEqual(await readdir(f.outDir), ["image.tar"]);
  await f.clean();
});

test("an interrupted build removes its container and leaves nothing at out", async t => {
  const f = await fixture(t, { rules: [{ prefix: ["sleep", "1000"], hang: true }] });
  const file = await f.recipe(`export default { from: "base:1", setup: image => image.exec(["sleep", "1000"]) };`);
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [bin, "image", "build", file, "--out", f.out], { cwd: f.directory, env: { ...process.env, ...f.env }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.once("close", (status, signal) => resolve({ status, signal })));
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const settled = { done: false };
  void exited.then(() => { settled.done = true; });
  await f.parked(settled);
  child.kill("SIGINT");
  const { status, signal } = await exited;
  assert.ok(status !== 0 || signal !== null, `the interrupted build did not succeed: ${stderr}`);
  assert.deepEqual(await readdir(f.outDir), []);
  await f.clean();
});

test("fabric image has a help page", async t => {
  const f = await fixture(t);
  for (const args of [["help", "image"], ["image", "--help"]]) {
    const result = f.cli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /fabric image build RECIPE\.mjs --out PATH/);
  }
  assert.match(f.cli(["help", "all"]).stdout, /fabric image build RECIPE\.mjs --out PATH/);
  assert.deepEqual(await f.calls(), []);
});

test("run, dry run, prepare and dev never import a recipe file", async t => {
  const f = await fixture(t);
  const marker = join(f.directory, "imported");
  const workspace = join(f.directory, "workspace");
  await mkdir(workspace);
  const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default { from: "base:1" };\n`;
  await writeFile(join(workspace, "recipe.mjs"), source);
  await writeFile(join(workspace, "image.recipe.mjs"), source);
  await writeFile(join(workspace, "fabric.recipe.mjs"), source);
  await writeFile(join(workspace, "x.tar"), tar([{ path: "file", data: "x\n" }]));
  const status = [];
  for (const args of [
    ["run", "--dry-run", "--no-project", "--root", "x.tar", "--", "true"],
    ["run", "--dry-run", "--no-project", "--", "true"],
    ["run", "--dry-run", "--project", ".", "--", "true"],
    ["run", "--dry-run", "--no-project", "--root", "recipe.mjs", "--", "true"],
    ["prepare", "--dry-run", "npm"],
  ]) {
    const result = f.cli(args, { cwd: workspace });
    status.push([args.join(" "), result.status, result.stderr.slice(0, 300)]);
    assert.equal(existsSync(marker), false, `fabric ${args.join(" ")} imported a recipe`);
  }
  for (const entry of status.slice(0, 3)) assert.equal(entry[1], 0, JSON.stringify(entry));
  assert.deepEqual(await f.calls(), [], "a dry run starts no docker command");

  // The one command that does import it, to show the marker is a real signal.
  const result = f.cli(["image", "build", join(workspace, "recipe.mjs"), "--out", f.out]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(marker, "utf8"), "imported");
});

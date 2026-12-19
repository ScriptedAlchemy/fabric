import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { containerImage, containerPlan, containerTools } from "../scripts/test-container.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the container runner isolates the host and pins its image", () => {
  const plan = containerPlan([], { uid: 501, gid: 20 });
  const index = plan.indexOf(containerImage);
  assert.ok(index > 0, "the plan names the pinned image");
  assert.match(containerImage, /@sha256:[0-9a-f]{64}$/, "the image is pinned by digest, like the native VM recipe's");

  const options = plan.slice(0, index);
  // A test that signals a process group must not be able to reach the host's processes or its network.
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--network"), ["none"]);
  assert.ok(options.includes("--rm") && options.includes("--init"));
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--user"), ["501:20"]);
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--pids-limit"), ["4096"]);

  // The checkout is the only host path the container sees, and no device unless a caller asks for one.
  assert.deepEqual(options.filter((_, at) => options[at - 1] === "--volume"), [`${root}:/work`]);
  assert.ok(!options.includes("--device"), "no device is passed by default");
  assert.ok(!options.includes("--privileged") && !options.includes("--pid"), "the container keeps its own namespaces");
  assert.deepEqual(containerPlan([], { kvm: true }).filter((_, at, all) => all[at - 1] === "--device"), ["/dev/kvm"]);
});

test("each container run removes only its own temporary files, including on failure", async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "fabric-container-")));
  const children = [];
  try {
    await mkdir(join(fixture, ".test-container"));
    await writeFile(join(fixture, ".test-container/sentinel"), "preexisting");
    await mkdir(join(fixture, "scripts"));
    await writeFile(join(fixture, "scripts/test.mjs"), `
      import { writeFileSync } from "node:fs";
      import { resolve } from "node:path";
      const status = process.argv.at(-1);
      if (process.env.FABRIC_TEST_OFFLINE !== "1") throw new Error("expected an offline test run");
      const scratch = resolve(process.env.TMPDIR);
      writeFileSync(resolve(scratch, status), status);
      console.log(scratch);
      for await (const _ of process.stdin) break;
      process.exitCode = Number(status);
    `);

    const start = async status => {
      const plan = containerPlan([status]);
      const env = { ...process.env, TMPDIR: fixture };
      for (const value of plan.filter((_, index) => plan[index - 1] === "--env")) {
        const [key, setting] = value.split("=", 2);
        env[key] = setting.replaceAll("/work/", "./");
      }
      const script = plan.at(-1).replaceAll("/work/", "./");
      assert.ok(!script.includes("/work"));
      const child = spawn("bash", ["-c", script], {
        cwd: fixture, env, stdio: ["pipe", "pipe", "inherit"],
      });
      const closed = once(child, "close");
      children.push({ child, closed });
      const directory = await Promise.race([
        once(createInterface({ input: child.stdout }), "line").then(([line]) => line),
        closed.then(([code]) => { throw new Error(`Container fixture exited before reporting its temporary directory (${code})`); }),
      ]);
      return { child, closed, directory };
    };

    const first = await start("0");
    const second = await start("42");
    assert.equal(dirname(first.directory), fixture);
    assert.equal(dirname(second.directory), fixture);
    const ownedFiles = [join(first.directory, "0"), join(second.directory, "42")];
    assert.deepEqual(await Promise.all(ownedFiles.map(file => readFile(file, "utf8"))), ["0", "42"]);
    first.child.stdin.end();
    assert.deepEqual(await first.closed, [0, null]);
    const sentinel = join(fixture, ".test-container/sentinel");
    assert.deepEqual((await Promise.allSettled([ownedFiles[1], sentinel].map(file => readFile(file, "utf8"))))
      .map(result => result.status === "fulfilled" ? result.value : result.reason.path), ["42", "preexisting"]);
    await assert.rejects(readdir(first.directory), { code: "ENOENT" });

    second.child.stdin.end();
    assert.deepEqual(await second.closed, [42, null]);
    assert.equal(await readFile(sentinel, "utf8"), "preexisting");
    await assert.rejects(readdir(second.directory), { code: "ENOENT" });
    assert.deepEqual((await readdir(fixture)).sort(), [".test-container", "scripts"]);
  } finally {
    for (const { child } of children) child.stdin.end();
    await Promise.allSettled(children.map(({ closed }) => closed));
    await rm(fixture, { recursive: true, force: true });
  }
});

test("the container runner refuses a group-writable checkout before creating scratch", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "fabric-container-shared-"));
  try {
    await chmod(fixture, 0o775);
    const script = containerPlan([]).at(-1).replaceAll("/work/", "./");
    const child = spawn("bash", ["-c", script], { cwd: fixture, stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { error += chunk; });
    assert.deepEqual(await once(child, "close"), [1, null]);
    assert.match(error, /checkout others can write without the sticky bit/);
    assert.equal((await stat(fixture)).mode & 0o7777, 0o775);
    assert.deepEqual(await readdir(fixture), []);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("the container runner forwards selectors to the Node project and refuses the others", () => {
  const command = containerPlan(["packages/provider/test/workspace-termination.test.ts", "--kvm"]).at(-1);
  assert.match(command, /^node scripts\/test\.mjs --project node 'packages\/provider\/test\/workspace-termination\.test\.ts'$/m);
  assert.ok(!command.includes("--kvm"), "the device flag is not a test selector");
  assert.match(containerPlan(["test/sp'oof.test.mjs"]).at(-1), /'test\/sp'\\''oof\.test\.mjs'/);
  for (const argument of ["--project", "--project=browser"]) {
    assert.throws(() => containerPlan([argument, "browser"]), /runs the Node project/);
  }
  // The Node project needs these beyond Node itself. The run checks for them, because a container with no network
  // cannot install anything and a missing tool would otherwise show up as a test that quietly skips.
  const suite = readFileSync(new URL("./span-shim.test.mjs", import.meta.url), "utf8");
  assert.ok(suite.includes("python3") && suite.includes("process.env.CC"), "the Span shim suite needs python3 and a compiler");
  assert.deepEqual(containerTools, ["git", "python3", "cc"]);
  const script = containerPlan([]).at(-1);
  assert.ok(!/apt-get|apk add|install/.test(script), "the run installs nothing inside the container");
  for (const tool of containerTools) assert.ok(script.includes(tool), `the run checks for ${tool}`);
  assert.match(script, /command -v "\$tool" >\/dev\/null \|\| \{ echo "the container image has no \$tool" >&2; exit 1; \}/);
});

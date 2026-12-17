import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildConfiguration } from "./federation-inputs.mjs";
import { packPackages } from "./pack.mjs";
import { published, root } from "./package-scope.mjs";

const repository = "ScriptedAlchemy/unkernel-runner-lab";
const read = (file, ...args) => execFileSync(file, args, { cwd: root, encoding: "utf8" }).trim();
const gh = (...args) => read("gh", ...args);
const gitEnvironment = source => Object.fromEntries(
  Object.entries(source ?? process.env).filter(([name]) => !name.startsWith("GIT_")),
);
function git(directory, args, env) {
  return execFileSync("git", ["-C", directory, ...args], {
    cwd: directory, env: gitEnvironment(env), encoding: "utf8",
  }).trim();
}
export function checkoutHead(directory = root, env = process.env) {
  return git(directory, ["rev-parse", "HEAD"], env);
}
export function checkoutDirty(directory = root, env = process.env) {
  return Boolean(git(directory, ["status", "--porcelain", "--untracked-files=normal"], env));
}
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const timestamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";

const rcBuildInputKeys = [
  "UNKERNEL_BUILD_DIR", "UNKERNEL_KERNEL_FILE", "UNKERNEL_STATE_FILE", "UNKERNEL_STARTUP_FILE", "UNKERNEL_REMOTE_NAME",
];

export function assertRcBuildInputs(env = process.env) {
  const source = env ?? {};
  const overrides = Object.keys(source)
    .filter(name => {
      const value = source[name];
      if (value === undefined) return false;
      if (rcBuildInputKeys.includes(name) || name.startsWith("PUBLIC_")) return true;
      return name === "NODE_ENV" && value !== "production";
    })
    .sort();
  if (overrides.length) {
    throw new Error(`An RC must use unmodified build inputs. Unset ${overrides.join(", ")} and rerun --rc.`);
  }
}

export function releaseBuild({ mode = "experimental", sha, timestamp: stamp = timestamp(), dirty, notes, env, environment } = {}) {
  if (!["experimental", "rc"].includes(mode)) throw new Error(`Unknown release channel ${mode}`);
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("A release requires the full current commit SHA.");
  if (typeof stamp !== "string" || !/^[0-9]{8}T[0-9]{6}Z$/.test(stamp)) {
    throw new Error("Release timestamps must use compact UTC form.");
  }
  if (mode === "rc") {
    assertRcBuildInputs(env ?? environment ?? process.env);
    if (dirty) {
      throw new Error("An RC must be built from a clean checkout. Commit or stash changes, then rerun --rc.");
    }
  }
  const version = `0.0.0-${mode}.${stamp}.g${sha.slice(0, 12)}`;
  return { mode, sha, timestamp: stamp, version, tag: `fabric-${version}`, dirty: Boolean(dirty), notes };
}

export function assertReleaseStillExact(build, sha, dirty) {
  if (sha !== build.sha) throw new Error("The checkout commit changed during the release check. Rerun the release check.");
  if (dirty !== build.dirty || (build.mode === "rc" && dirty)) {
    throw new Error(build.mode === "rc"
      ? "The RC checkout became dirty. Rerun --rc from a clean checkout."
      : "The checkout changed during verification. Rerun the release check.");
  }
}

export function assertReleaseWorkflow(sha, env) {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_SHA !== sha ||
      env.GITHUB_REPOSITORY?.toLowerCase() !== repository.toLowerCase() ||
      !env.RUNNER_TEMP || !env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("Publish through the Unkernel smoke test workflow on main with GitHub Actions OIDC.");
  }
}

function checkPublication(run, build) {
  const { mode = "experimental", sha, dirty, notes } = build;
  if (mode === "rc" && dirty) throw new Error("An RC must be built from a clean checkout, even with --notes.");
  if (mode !== "rc" && dirty && !notes?.trim()) {
    throw new Error("Describe the uncommitted build with --notes before sharing it.");
  }
  if (run("repo", "view", repository, "--json", "visibility", "--jq", ".visibility") !== "PRIVATE") {
    throw new Error("This command only publishes private GitHub prereleases.");
  }
  if (run("api", `repos/${repository}/commits/${sha}`, "--jq", ".sha") !== sha) {
    throw new Error("The base commit must exist in the release repository.");
  }
}

function kernelSummary(kernels) {
  if (typeof kernels === "string") return `Wasm SHA-256 \`${kernels}\``;
  const entries = Array.isArray(kernels)
    ? kernels.map(entry => Array.isArray(entry) ? entry : [entry.name, entry.digest])
    : Object.entries(kernels ?? {});
  if (!entries.length) return "No kernel digests recorded";
  return [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, hash]) => name === "unkernel.wasm"
      ? `Wasm SHA-256 \`${hash}\``
      : `\`${name}\` SHA-256 \`${hash}\``)
    .join(" · ");
}

function releaseNotes(build, kernels) {
  const { mode = "experimental", dirty, notes, sha, tag, version } = build;
  const summary = mode === "rc"
    ? "**Release candidate.** Built from a clean base commit and verified from the eight installed tarballs."
    : "**Experimental local build.** " + (dirty
      ? "The assets include uncommitted changes. The tag and GitHub source archives identify only the base commit."
      : "Built from the tagged commit.");
  return [
    summary,
    notes?.trim(),
    `Base commit \`${sha}\` · ${kernelSummary(kernels)}`,
    "With Node 24.20 or newer, npm and an authenticated GitHub CLI, run in a new directory.",
    ["```sh", `gh release download ${tag} -R ${repository} -D packages &&`,
      "  (cd packages && shasum -a 256 -c SHA256SUMS) &&",
      `  npm install --ignore-scripts ./packages/fabric-cli-${version}.tgz &&`, "  ./node_modules/.bin/fabric doctor", "```"].join("\n"),
    "Keep the eight tarballs together for reinstalls. For a per-user installation, run `sh packages/install.sh --release packages`.",
  ].filter(Boolean).join("\n\n");
}

export function createPrerelease(run, build, assets, kernels) {
  // A build and guest boot can take a while. Recheck the destination before uploading any bytes.
  checkPublication(run, build);
  const { mode = "experimental", timestamp } = build;
  return run("release", "create", build.tag, ...assets, "--repo", repository, "--target", build.sha,
    "--prerelease", "--latest=false",
    "--title", `${mode === "rc" ? "Fabric RC" : "Fabric experimental"} · ${timestamp}`,
    "--notes", releaseNotes(build, kernels));
}

export async function publishPrerelease(run, build, assets, kernels, afterCreate) {
  const url = createPrerelease(run, build, assets, kernels);
  try {
    await afterCreate(url);
  } catch (error) {
    try {
      run("release", "delete", build.tag, "--repo", repository, "--yes", "--cleanup-tag");
    } catch (cleanupError) {
      console.error(`Could not delete published release ${build.tag}: ${cleanupError?.message ?? cleanupError}`);
    }
    throw error;
  }
  return url;
}

export function assertReleaseAssets(directory, version) {
  const names = [...published.map(name => `fabric-${name}-${version}.tgz`), "install.sh"];
  const assets = readdirSync(directory, { withFileTypes: true });
  const expected = new Set([...names, "SHA256SUMS"]);
  if (assets.length !== expected.size || assets.some(file => !file.isFile() || !expected.has(file.name))) {
    throw new Error(`Expected exactly eight versioned sibling tarballs for ${version}, install.sh and SHA256SUMS`);
  }
  const sums = readFileSync(join(directory, "SHA256SUMS"), "utf8").trimEnd().split("\n");
  if (sums.length !== names.length) throw new Error("SHA256SUMS must cover each asset exactly once.");
  for (const name of names) {
    if (!sums.includes(`${digest(join(directory, name))}  ${name}`)) throw new Error(`Checksum verification failed for ${name}`);
  }
}

export function assertInstalledPackages(modules, version) {
  for (const name of published) {
    const pkg = JSON.parse(readFileSync(join(modules, "@fabric", name, "package.json"), "utf8"));
    if (pkg.version !== version || pkg.name !== "@fabric/" + name || pkg.private !== true) {
      throw new Error(`Expected private @fabric/${name} at ${version}`);
    }
    for (const [dependency, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/") && spec !== `file:./fabric-${dependency.slice("@fabric/".length)}-${version}.tgz`) {
        throw new Error(`${pkg.name} must use its sibling tarball for ${dependency}`);
      }
    }
  }
}

const kernelFile = name => /^unkernel(?:-[A-Za-z0-9]+)*\.wasm(?:\.gz)?$/.test(name);

function kernelNames(directory) {
  if (!existsSync(directory)) throw new Error(`Kernel directory does not exist: ${directory}`);
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && kernelFile(entry.name))
    .map(entry => entry.name)
    .sort();
}

export function kernelDigests(directory) {
  const names = kernelNames(directory);
  if (!names.length) throw new Error(`No selected Wasm kernels found in ${directory}`);
  return Object.fromEntries(names.map(name => [name, digest(join(directory, name))]));
}

export function assertKernelsMatch(sourceNodeDirectory, installedNodeDirectory, selectedKernelFile) {
  if (selectedKernelFile) {
    const selected = resolve(root, selectedKernelFile);
    const installedKernel = join(installedNodeDirectory, "unkernel.wasm");
    if (!existsSync(selected) || !existsSync(installedKernel) || digest(selected) !== digest(installedKernel)) {
      throw new Error(`Installed kernel does not match the selected source artifact (build-selected kernel): ${selected}`);
    }
  }
  const source = kernelNames(sourceNodeDirectory);
  if (!source.length) throw new Error(`No selected Wasm kernels found in ${sourceNodeDirectory}`);
  const installed = kernelNames(installedNodeDirectory);
  if (JSON.stringify(installed) !== JSON.stringify(source)) {
    throw new Error(`Installed kernels ${installed.join(", ")} do not match source artifacts ${source.join(", ")}`);
  }
  for (const name of source) {
    if (digest(join(sourceNodeDirectory, name)) !== digest(join(installedNodeDirectory, name))) {
      throw new Error(`Installed kernel differs from the source build artifact: ${name}`);
    }
  }
}

export function assertPreflightJob(job) {
  if (!job || job.state !== "refused") {
    throw new Error(`Missing-provider preflight must be refused, got ${job?.state ?? "missing job"}`);
  }
  if (job.exitCode !== undefined) throw new Error("A preflight refusal must not invent a guest exit code");
  if (!/No running Fabric provider/.test(job.problem ?? "")) {
    throw new Error(`Preflight refusal lacks the provider reason: ${job.problem ?? ""}`);
  }
}

export function verifyPreflight(cli, project, env) {
  const home = mkdtempSync(join(project, "preflight-"));
  const homeEnv = { ...env, FABRIC_HOME: home };
  const run = spawnSync(cli, ["run", "--on", "missing", "--no-project", "true"], {
    cwd: project, env: homeEnv, encoding: "utf8",
  });
  if (run.error) throw run.error;
  if (run.status !== 1) throw new Error(`Expected missing-provider CLI status 1. Got ${run.status ?? run.signal}. ${run.stderr}`);
  const id = /fabric: job ([0-9a-f-]{36}) /.exec(run.stderr)?.[1];
  if (!id) throw new Error(`Missing-provider run did not record a job ID: ${run.stderr}`);
  const inspect = spawnSync(cli, ["inspect", id, "--json"], { cwd: project, env: homeEnv, encoding: "utf8" });
  if (inspect.status !== 0) throw new Error(inspect.stderr || inspect.stdout);
  const job = JSON.parse(inspect.stdout);
  assertPreflightJob(job);
  const explain = spawnSync(cli, ["explain", id], { cwd: project, env: homeEnv, encoding: "utf8" });
  if (explain.status !== 0) throw new Error(explain.stderr);
  if (/Exit \d/.test(explain.stdout)) throw new Error("Preflight explanation reported a guest exit");
}

async function verifyDashboard(cli, project, env, marker) {
  const child = spawn(cli, ["dashboard"], { cwd: project, env, stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  const signal = AbortSignal.timeout(30_000);
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    let line = "";
    for await (const chunk of child.stdout) {
      line += chunk;
      if (line.includes("\n")) break;
    }
    if (!line) throw new Error("The installed dashboard did not start.");
    const { origin, hash, hostname } = new URL(line.trim());
    if (hostname !== "127.0.0.1" || !hash) throw new Error("Expected a private loopback dashboard.");
    const request = async path => {
      const response = await fetch(origin + path, {
        method: "POST", signal, headers: { Origin: origin, Authorization: "Bearer " + hash.slice(1) },
      });
      if (!response.ok) throw new Error(`Dashboard ${path} returned HTTP ${response.status}.`);
      return response;
    };
    const [job] = await (await request("/jobs")).json();
    if (job?.state !== "succeeded" || await (await request(`/logs/${job.id}`)).text() !== marker) {
      throw new Error("The dashboard did not return the installed SDK job's output.");
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
    signal.removeEventListener("abort", stop);
  }
}

async function verifyRcEvidence(cli, project, env, version) {
  verifyPreflight(cli, project, env);
  const workspace = join(project, "workspace");
  mkdirSync(workspace, { recursive: true });
  const marker = "rc-project-marker";
  writeFileSync(join(workspace, "marker.txt"), marker);
  const output = execFileSync(cli, [
    "run", "--preset", "portable", "--project", workspace, "--cpus", "1", "--memory-mib", "256", "cat", "marker.txt",
  ], { cwd: project, env, encoding: "utf8" });
  if (output !== marker) throw new Error(`Portable project I/O returned ${JSON.stringify(output)}`);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createFabric } from "@fabric/cli/sdk";
    import assert from "node:assert/strict";
    const marker = process.env.FABRIC_RC_MARKER;
    await using client = createFabric({ home: process.env.FABRIC_HOME });
    const result = await client.run("cat", ["marker.txt"], {
      placement: "portable", project: process.env.FABRIC_RC_WORKSPACE,
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), marker);
    const jobs = await client.jobs();
    const job = jobs.find(entry => entry.id === result.id);
    assert.ok(job, "SDK job history must contain the project run");
    assert.equal(job.state, "succeeded");
    assert.equal(job.exitCode, 0);
    assert.equal((await client.logs(result.id)).toString(), marker);
  `], {
    cwd: project,
    env: { ...env, FABRIC_RC_WORKSPACE: workspace, FABRIC_RC_MARKER: marker },
    stdio: "inherit",
  });
  await verifyDashboard(cli, project, env, marker);
  console.log(`Verified RC preflight, portable project I/O, SDK history and dashboard at ${version}`);
}

async function verify(directory, version, build, { sourceNodeDirectory, selectedKernelFile }) {
  assertReleaseAssets(directory, version);
  const project = mkdtempSync(join(dirname(directory), "consumer-"));
  const env = { ...process.env, FABRIC_HOME: join(project, ".fabric"), npm_config_cache: join(project, "cache") };
  for (const key of ["UNKERNEL_BUILD_DIR", "UNKERNEL_KERNEL_FILE", "FABRIC_NATIVE_IMAGE_DIR", "NODE_PATH"]) delete env[key];
  const execute = (file, args) => execFileSync(file, args, { cwd: project, env, stdio: "inherit" });
  execute("npm", ["install", "--prefix", project, "--ignore-scripts", "--no-audit", "--no-fund", join(directory, `fabric-cli-${version}.tgz`)]);
  const modules = join(project, "node_modules");
  assertInstalledPackages(modules, version);
  const installedCli = join(modules, "@fabric", "cli");
  const installedNode = join(installedCli, "remote", "node");
  assertKernelsMatch(sourceNodeDirectory, installedNode, selectedKernelFile);
  const cli = join(modules, ".bin", "fabric");
  execute(cli, ["doctor"]);
  execute(cli, ["run", "--no-project", "--preset", "portable", "--cpus", "1", "--memory-mib", "256", "uname", "-sm"]);
  execute(process.execPath, ["--input-type=module", "-e", `
    import { createFabric } from "@fabric/cli/sdk";
    import assert from "node:assert/strict";
    await using client = createFabric();
    const [job] = await client.jobs();
    assert.equal(job.state, "succeeded");
    assert.match((await client.logs(job.id)).toString(), /^Linux [a-zA-Z0-9_]+\\s*$/);
  `]);
  if (build.mode === "rc") await verifyRcEvidence(cli, project, env, version);
  console.log(`Verified ${published.length} packages, kernels, portable guest and SDK at ${version}`);
  return kernelDigests(installedNode);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { publish: { type: "boolean" }, notes: { type: "string" }, rc: { type: "boolean" } } });
  const mode = values.rc ? "rc" : "experimental";
  const configuration = await buildConfiguration(root);
  const sha = checkoutHead(root);
  const build = releaseBuild({
    mode, sha, timestamp: timestamp(), dirty: checkoutDirty(root), notes: values.notes, env: configuration.env,
  });
  if (values.publish) {
    assertReleaseWorkflow(sha, process.env);
    checkPublication(gh, build);
  }
  const verification = {
    sourceNodeDirectory: join(configuration.directory, "node"),
    selectedKernelFile: configuration.kernelFile,
  };

  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  assertReleaseStillExact(build, checkoutHead(root), checkoutDirty(root));
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "fabric-github-"));
  try {
    const output = join(scratch, "assets");
    const packages = packPackages(output, { experimental: build.version, buildDir: configuration.directory });
    const installer = join(output, "install.sh");
    copyFileSync(join(root, "packages/cli/install.sh"), installer);
    const assets = [...packages.map(pkg => pkg.path), installer];
    const checksums = join(output, "SHA256SUMS");
    writeFileSync(checksums, assets.map(path => `${digest(path)}  ${basename(path)}\n`).join(""));
    assets.push(checksums);
    const kernels = await verify(output, build.version, build, verification);
    if (values.publish) {
      assertReleaseStillExact(build, checkoutHead(root), checkoutDirty(root));
      execFileSync("cosign", ["sign-blob", "--yes", "--bundle",
        join(process.env.RUNNER_TEMP, "SHA256SUMS.sigstore.json"), checksums], { stdio: "inherit" });
      await publishPrerelease(gh, build, assets, kernels, async url => {
        console.log(url);
        const download = join(scratch, "download");
        mkdirSync(download);
        gh("release", "download", build.tag, "--repo", repository, "--dir", download);
        for (const path of assets) {
          if (digest(join(download, basename(path))) !== digest(path)) throw new Error(`Release asset changed: ${basename(path)}`);
        }
        await verify(download, build.version, build, verification);
        console.log(`Verified GitHub download from ${url}`);
      });
    } else {
      console.log("Local check passed. Publish an RC with gh workflow run unkernel.yml --ref main -f release_rc=true");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { packPackages } from "./pack.mjs";
import { published, root } from "./package-scope.mjs";

const repository = "ScriptedAlchemy/unkernel-runner-lab";
const read = (file, ...args) => execFileSync(file, args, { cwd: root, encoding: "utf8" }).trim();
const gh = (...args) => read("gh", ...args);
const head = () => read("git", "rev-parse", "HEAD");
const changed = () => Boolean(read("git", "status", "--porcelain", "--untracked-files=normal"));
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function checkPublication(run, { sha, dirty, notes }) {
  if (dirty && !notes?.trim()) throw new Error("Describe the uncommitted build with --notes before sharing it.");
  if (run("repo", "view", repository, "--json", "visibility", "--jq", ".visibility") !== "PRIVATE") {
    throw new Error("This command only publishes private GitHub prereleases.");
  }
  if (run("api", `repos/${repository}/commits/${sha}`, "--jq", ".sha") !== sha) {
    throw new Error("The base commit must exist in the release repository.");
  }
}

export function createPrerelease(run, build, assets, wasm) {
  // A build and guest boot can take a while. Recheck the destination before uploading any bytes.
  checkPublication(run, build);
  const { dirty, sha, version, timestamp, tag } = build;
  const notes = [
    "**Experimental local build.** " + (dirty
      ? "The assets include uncommitted changes. The tag and GitHub source archives identify only the base commit."
      : "Built from the tagged commit."),
    build.notes?.trim(),
    `Base commit \`${sha}\` · Wasm SHA-256 \`${wasm}\``,
    "With Node 24.20 or newer, npm and an authenticated GitHub CLI, run in a new directory.",
    ["\`\`\`sh", `gh release download ${tag} -R ${repository} -D packages &&`,
      "  (cd packages && shasum -a 256 -c SHA256SUMS) &&",
      `  npm install --ignore-scripts ./packages/fabric-cli-${version}.tgz &&`, "  ./node_modules/.bin/fabric doctor", "\`\`\`"].join("\n"),
    "Keep the eight tarballs together for reinstalls. For a per-user installation, run \`sh packages/install.sh --release packages\`.",
  ].filter(Boolean).join("\n\n");
  return run("release", "create", tag, ...assets, "--repo", repository, "--target", sha,
    "--prerelease", "--latest=false", "--title", `Fabric experimental · ${timestamp}`, "--notes", notes);
}

function verify(directory, version) {
  const project = mkdtempSync(join(dirname(directory), "consumer-"));
  const env = { ...process.env, FABRIC_HOME: join(project, ".fabric"), npm_config_cache: join(project, "cache") };
  for (const key of ["UNKERNEL_BUILD_DIR", "UNKERNEL_KERNEL_FILE", "FABRIC_NATIVE_IMAGE_DIR", "NODE_PATH"]) delete env[key];
  const execute = (file, args) => execFileSync(file, args, { cwd: project, env, stdio: "inherit" });
  execute("npm", ["install", "--prefix", project, "--ignore-scripts", "--no-audit", "--no-fund", join(directory, `fabric-cli-${version}.tgz`)]);
  const modules = join(project, "node_modules");
  for (const name of published) {
    const pkg = JSON.parse(readFileSync(join(modules, "@fabric", name, "package.json")));
    if (pkg.version !== version || pkg.name !== "@fabric/" + name || pkg.private !== true) {
      throw new Error(`Expected private @fabric/${name} at ${version}`);
    }
    for (const [dependency, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (dependency.startsWith("@fabric/") && spec !== `file:./fabric-${dependency.slice("@fabric/".length)}-${version}.tgz`) {
        throw new Error(`${pkg.name} must use its sibling tarball for ${dependency}`);
      }
    }
  }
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
  console.log(`Verified ${published.length} packages, portable guest and SDK at ${version}`);
  return digest(join(modules, "@fabric/cli/remote/node/unkernel.wasm"));
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { publish: { type: "boolean" }, notes: { type: "string" } } });
  const sha = head();
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
  const version = `0.0.0-experimental.${timestamp}.g${sha.slice(0, 12)}`;
  const tag = `fabric-${version}`;
  const build = { sha, timestamp, version, tag, dirty: changed(), notes: values.notes };
  if (values.publish) checkPublication(gh, build);

  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "fabric-github-"));
  try {
    const output = join(scratch, "assets");
    const packages = packPackages(output, { experimental: version });
    const installer = join(output, "install.sh");
    copyFileSync(join(root, "packages/cli/install.sh"), installer);
    const assets = [...packages.map(pkg => pkg.path), installer];
    const checksums = join(output, "SHA256SUMS");
    writeFileSync(checksums, assets.map(path => `${digest(path)}  ${basename(path)}\n`).join(""));
    assets.push(checksums);
    const wasm = verify(output, version);
    if (values.publish) {
      if (head() !== sha || changed() !== build.dirty) throw new Error("The checkout changed during verification. Rerun the release check.");
      const url = createPrerelease(gh, build, assets, wasm);
      console.log(url);
      const download = join(scratch, "download");
      mkdirSync(download);
      gh("release", "download", tag, "--repo", repository, "--dir", download);
      for (const path of assets) {
        if (digest(join(download, basename(path))) !== digest(path)) throw new Error(`Release asset changed: ${basename(path)}`);
      }
      verify(download, version);
      console.log(`Verified GitHub download from ${url}`);
    } else {
      const notes = build.dirty ? ' --notes "Describe uncommitted changes and known limitations"' : "";
      console.log(`Local check passed. To create a private prerelease, run npm run release:github -- --publish${notes}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

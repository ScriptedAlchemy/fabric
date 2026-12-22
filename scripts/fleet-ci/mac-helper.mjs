import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperSourceDigest } from "../native-image-check.mjs";

const workflow = ".github/workflows/unkernel.yml";
const platform = "darwin-arm64";
const helper = "unkernel-vz";
const directory = `${platform}/node/native`;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function macInputs(root) {
  const source = helperSourceDigest(root, helper);
  const inputs = [source, ...[workflow, "scripts/build-native.mjs", "scripts/native-image-check.mjs"]
    .map(path => digest(readFileSync(join(root, path))))];
  return { source, key: `native-${platform}-${digest(inputs.join("\n"))}` };
}

const limits = { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 };
const github = path => execFileSync("gh", ["api", path], limits);

export function restoreMacHelper({ source, key }, repository, output, request = github) {
  const repo = path => request(`repos/${repository}/${path}`);
  const api = path => repo(`actions/${path}`);
  const { artifacts } = JSON.parse(api(`artifacts?name=${key}`));
  for (const artifact of artifacts) {
    const origin = artifact.workflow_run;
    if (artifact.name !== key || artifact.expired || origin?.head_branch !== "main" ||
        origin.head_repository_id !== origin.repository_id) continue;
    const run = JSON.parse(api(`runs/${origin.id}`));
    if (run.path !== workflow || run.event !== "push" || run.conclusion !== "success" ||
        run.head_branch !== "main" || run.head_sha !== origin.head_sha ||
        run.repository.full_name !== repository || run.head_repository.full_name !== repository) continue;
    // A run names its branch without proving its commit is there, so ask the branch itself. Page 2 leaves out the file list.
    const tip = JSON.parse(repo("git/ref/heads/main")).object.sha;
    const comparison = JSON.parse(repo(`compare/${run.head_sha}...${tip}?per_page=1&page=2`));
    if (comparison.merge_base_commit.sha !== run.head_sha) continue;

    const bytes = api(`artifacts/${artifact.id}/zip`);
    if (artifact.digest !== "sha256:" + digest(bytes)) throw new Error("GitHub archive digest mismatch");
    using scratch = mkdtempDisposableSync(join(tmpdir(), "mac-helper-"));
    const archive = join(scratch.path, "helper.zip");
    writeFileSync(archive, bytes);
    const read = path => execFileSync("unzip", ["-p", archive, `${directory}/${path}`], limits);
    const record = JSON.parse(read("manifest.json"))[platform]?.[helper];
    const binary = read(`${platform}/${helper}`);
    if (record?.file !== helper || record.source !== source || !binary.length || record.sha256 !== digest(binary)) {
      throw new Error("Invalid macOS helper or source digest");
    }
    const target = join(output, directory);
    mkdirSync(join(target, platform), { recursive: true });
    writeFileSync(join(target, platform, helper), binary, { mode: 0o755 });
    writeFileSync(join(target, "manifest.json"), JSON.stringify({ [platform]: { [helper]: record } }) + "\n");
    return run.head_sha;
  }
}

if (import.meta.main) {
  const inputs = macInputs(process.cwd());
  appendFileSync(process.env.GITHUB_OUTPUT, `key=${inputs.key}\n`);
  try {
    const commit = restoreMacHelper(inputs, process.env.GITHUB_REPOSITORY, "native-assets");
    if (commit) {
      console.log(`Verified macOS helper from main ${commit}`);
      appendFileSync(process.env.GITHUB_OUTPUT, "hit=true\n");
    } else console.log("No matching successful main build. Building on macOS.");
  } catch (error) {
    console.warn("Could not verify an earlier helper. Building on macOS.", error.message);
  }
}

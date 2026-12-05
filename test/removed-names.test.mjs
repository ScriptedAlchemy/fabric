import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const { entries, exceptions } = JSON.parse(readFileSync(new URL("./removed-names.json", import.meta.url), "utf8"));
const retired = entries.map(entry => ({ ...entry, matcher: new RegExp(entry.pattern) }));
const source = /\.(?:[cm]?[jt]sx?|[ch]|cc|cpp|hpp|css|html|json|py|rs|sh|swift|wat|ya?ml|zig)$/;

function publicFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  // Use repository files, including new unignored files, so local builds and downloaded dependencies stay out.
  return [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, env, encoding: "utf8" }).split("\0"))].filter(path =>
    !path.startsWith("lab/") && !path.startsWith("demos/cluster/results/") &&
    (/\.md$/i.test(path) || path === "package.json" || path === "rsbuild.config.mjs" ||
      (/^(?:federation|scripts|demos|packages)\//.test(path) && source.test(path))) &&
    existsSync(resolve(root, path)));
}

test("removed public names stay removed", { todo: "The next stage removes the existing documentation hits" }, () => {
  const hits = [];
  const accepted = new Map(exceptions.map(({ path, name, line }) => [
    `${path}\0${name}`, line ? new RegExp(line) : /./,
  ]));
  for (const path of publicFiles()) {
    const report = (text, number) => {
      for (const { name, kind, commit, matcher } of retired) {
        if (matcher.test(text) && !accepted.get(`${path}\0${name}`)?.test(text)) {
          hits.push(`${path}:${number} ${kind} ${name} (${commit})`);
        }
      }
    };
    report(path, 1);
    let historicalDepth = 0, fence;
    const lines = readFileSync(resolve(root, path), "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (path === "demos/cluster/BENCHMARKS.md") {
        const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (delimiter) {
          const [, marker, suffix] = delimiter;
          if (!fence) fence = marker;
          else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) fence = undefined;
        } else if (!fence) {
          const heading = /^(#{1,6})\s+(.+)$/.exec(line);
          if (heading) {
            const [, hashes, title] = heading;
            if (hashes.length <= historicalDepth) historicalDepth = 0;
            if (title.startsWith("Historical: ")) historicalDepth = hashes.length;
          }
        }
        if (historicalDepth) continue;
      }
      report(line, index + 1);
    }
  }
  assert.ok(!hits.length, `${hits.length} removed-name hits:\n${hits.join("\n")}`);
});

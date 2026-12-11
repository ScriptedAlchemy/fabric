import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const { entries, exceptions } = JSON.parse(readFileSync(new URL("./removed-names.json", import.meta.url), "utf8"));
const retired = entries.map(entry => ({ ...entry, matcher: new RegExp(entry.pattern) }));

function publicFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  // Use repository files, including new unignored files, so local builds and downloaded dependencies stay out.
  return [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, env, encoding: "utf8" }).split("\0"))].filter(path =>
    !path.startsWith("lab/") && !path.startsWith("demos/cluster/results/") &&
    (/\.md$/i.test(path) || path === "package.json" || path === "rsbuild.config.mjs" ||
      /^(?:scripts|demos|packages)\//.test(path)) &&
    existsSync(resolve(root, path)));
}

test("removed boot options match object keys, not quoted CLI output", () => {
  const matcher = name => retired.find(entry => entry.name === name).matcher;
  for (const word of ["fabric", "cluster"]) {
    const removed = matcher(`options.${word}`);
    for (const line of [`${word}: receipt {"job":"a","provider":{"id":"SHA256:x"}}`, `${word}: refused · mount-denied`,
      `  ${word}: queued · alpha (ready): 0 free slots`]) {
      assert.doesNotMatch(line, removed);
    }
    for (const line of [`boot(kernel, { ${word}: peers })`, `  ${word}: peers,`, `  ${word}: { transport },`, `  "${word}": { "transport": {} },`,
      `{"${word}":1}`, `'${word}': peers`, `options?.${word}`]) {
      assert.match(line, removed);
    }
  }
});

test("removed public names stay removed", () => {
  const hits = [];
  const accepted = new Map(exceptions.map(({ path, name, line }) => [
    `${path}\0${name}`, new RegExp(line),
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
    const bytes = readFileSync(resolve(root, path));
    if (bytes.includes(0) || !isUtf8(bytes)) continue;
    let historicalDepth = 0, fence;
    const lines = bytes.toString().split(/\r?\n/);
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
            if (!historicalDepth && title.startsWith("Historical: ")) historicalDepth = hashes.length;
          }
        }
        if (historicalDepth) continue;
      }
      report(line, index + 1);
    }
  }
  assert.ok(!hits.length, `${hits.length} removed-name hits:\n${hits.join("\n")}`);
});

test("the rebuilt vendor SDK and kernel do not expose the retired page grant hook", () => {
  for (const path of [
    "js/core/instance.ts", "js/core/kernel.ts", "src/emu/kwemu.zig", "build.zig", "kernel/build.sh",
  ]) {
    const text = readFileSync(resolve(root, "third_party/unkernel", path), "utf8");
    assert.doesNotMatch(text, /user[_-]?page[_-]?grant/i, path);
  }
});

import "./private-home.mjs";
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const { patterns, exceptions } = JSON.parse(readFileSync(new URL("./removed-names.json", import.meta.url), "utf8"));
const retired = Object.entries(patterns).map(([name, pattern]) => ({ name, matcher: new RegExp(pattern) }));
const projectSettings = retired.find(rule => rule.name === "project-settings-file");

function publicFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, env, encoding: "utf8" }).split("\0"))].filter(path =>
    !path.startsWith("lab/") && !path.startsWith("demos/cluster/results/") &&
    (/\.md$/i.test(path) || path === "package.json" || path === "rsbuild.config.mjs" ||
      /^(?:scripts|demos|packages)\//.test(path) || /^test\/.*\.[cm]?[jt]s$/.test(path) ||
      projectSettings.matcher.test(path)) &&
    existsSync(resolve(root, path)));
}

test("removed boot options match object keys, not quoted CLI output", () => {
  for (const word of ["fabric", "cluster"]) {
    const removed = new RegExp(patterns[`options.${word}`]);
    for (const line of [`${word}: receipt {"job":"a","provider":{"id":"SHA256:x"}}`, `${word}: refused · mount-denied`,
      `  ${word}: queued · alpha (ready): 0 free slots`]) {
      assert.doesNotMatch(line, removed);
    }
    for (const line of [`boot({ kernel, ${word}: peers })`, `  ${word}: peers,`, `  ${word}: { transport },`, `  "${word}": { "transport": {} },`,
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
    const checks = path.startsWith("test/") ? [projectSettings] : retired;
    const report = (text, number) => {
      for (const { name, matcher } of checks) {
        if (matcher.test(text) && !accepted.get(`${path}\0${name}`)?.test(text)) {
          hits.push(`${path}:${number} ${name}`);
        }
      }
    };
    report(path, 1);
    const bytes = readFileSync(resolve(root, path));
    if (bytes.includes(0) || !isUtf8(bytes)) continue;
    const lines = bytes.toString().split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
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

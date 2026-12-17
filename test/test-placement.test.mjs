import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";

function imports(source, specifier) {
  return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"']+)\1/g)]
    .some(([, , name]) => specifier.test(name));
}

function expectedRunner(source, workerSource = "") {
  if (imports(source, /^@rstest\/browser$/) || /\b(?:chromium|firefox|webkit)\.launch\(/.test(source)) {
    return { directory: "test/rstest/browser/", runner: "@rstest/core" };
  }

  const remote = /\b(?:loadNodeRemote|loadBrowserRemote|bootNodeMachine|browserMachine)\s*\(/;
  if (imports(source, /^(?:unkernel_remote|fabric_[0-9a-f]{64})\//)
      || /\.loadRemote\s*\(/.test(source)
      || remote.test(source)
      || /\.capabilities\.load\s*\(/.test(source)
      || remote.test(workerSource)
      || (imports(source, /^@module-federation\//) && /\bfabricRemotes\s*\(/.test(source) && /\.submit\s*\(/.test(source))) {
    return { directory: "test/rstest/federation/", runner: "@rstest/core" };
  }
  return { runner: "node:test" };
}

function misplaced(file, source, workerSource) {
  const cliSource = posix.join("packages/cli", "command.ts");
  for (const [, path] of source.matchAll(/["'`]([^"'`\n]*\/command\.ts)["'`]/g)) {
    const target = posix.join(posix.dirname(file), path);
    if (target === cliSource || path === cliSource) {
      return `${file} bypasses the CLI bundle. Use mainModule from packages/cli/src/build-dir.ts and rebuild with npm run build:cli.`;
    }
  }
  const { directory, runner } = expectedRunner(source, workerSource);
  const inProject = directory ? file.startsWith(directory) : !file.startsWith("test/rstest/");
  const correctRunner = imports(source, runner === "node:test" ? /^node:test$/ : /^@rstest\/core$/);
  const wrongRunner = imports(source, runner === "node:test" ? /^@rstest\/core$/ : /^node:test$/);
  return inProject && correctRunner && !wrongRunner ? undefined
    : `${file} belongs ${directory ? `under ${directory}` : "in the Node suite outside test/rstest/"} and must import ${runner}`;
}

test("test placement reports the correct project and rejects mixed test runner imports", () => {
  const declarations = (...names) => names.map(name => `import ${JSON.stringify(name)};`).join("\n");
  assert.match(misplaced("test/remote.test.ts", declarations("node:test", "unkernel_remote/machine")),
    /under test\/rstest\/federation\/ and must import @rstest\/core/);
  assert.match(misplaced("test/rstest/federation/screen.test.ts", declarations("@rstest/browser", "@rstest/core")),
    /under test\/rstest\/browser\//);
  assert.match(misplaced("test/rstest/federation/parser.test.ts", declarations("node:test", "@rstest/core")),
    /Node suite outside test\/rstest\/ and must import node:test/);
});

test("CLI tests use the bundled command even when a source entry is available", () => {
  const source = 'import test from "node:test"; const sourceCli = fileURLToPath(new URL("../command.ts", import.meta.url));';
  assert.match(misplaced("packages/cli/test/cli.test.ts", source), /Use mainModule/);
});

test("browser and remote tests use their Rstest project and other tests use node:test", () => {
  const root = new URL("../", import.meta.url);
  const read = file => readFileSync(new URL(file, root), "utf8");
  const files = globSync(["test/**/*.test.*", "packages/*/test/**/*.test.*", "demos/*/*.test.*"], { cwd: root });
  const failures = [];
  for (const file of files) {
    const source = read(file);
    const workers = [...source.matchAll(/\bnew URL\(\s*["'](\.[^"']*-worker\.mjs)["']\s*,\s*import\.meta\.url\)/g)]
      .map(([, path]) => readFileSync(new URL(path, new URL(file, root)), "utf8")).join("\n");
    const problem = misplaced(file, source, workers);
    if (problem) failures.push(problem);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

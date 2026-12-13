// Run the demo projects outside the checkout against the same tarballs as a release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { packPackages } from "./pack.mjs";
import { root, selectedPackages } from "./package-scope.mjs";

const demoFiles = {
  hello: ["README.md"],
  application: ["README.md", "host.mjs", "release.mjs", "rsbuild.config.mjs", "smoke.mjs", "src", "tsconfig.json", "typecheck.ts"],
  consumer: ["README.md", "chromium.mjs", "node.mjs", "rsbuild.config.mjs", "smoke.mjs", "src", "tsconfig.json"],
};

export function verifyInstalledDemos(tarballs, manager = "npm") {
  assert.ok(["npm", "pnpm"].includes(manager), "Choose npm or pnpm");
  const directory = mkdtempSync(join(tmpdir(), "fabric-installed-demos-"));
  const paths = new Map(tarballs.map(({ name, path }) => [name, path]));
  const env = { ...process.env };
  for (const key of ["NODE_PATH", "NODE_OPTIONS", "UNKERNEL_BUILD_DIR", "FABRIC_NATIVE_IMAGE_DIR", "CONSUMER_DIST"]) delete env[key];
  let remotes;
  try {
    for (const [demo, files] of Object.entries(demoFiles)) {
      const cwd = join(directory, demo);
      mkdirSync(cwd);
      const source = join(root, "demos", demo);
      const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      for (const file of files) cpSync(join(source, file), join(cwd, file), { recursive: true });
      const requested = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(name => name.startsWith("@fabric/"));
      const local = Object.fromEntries(selectedPackages(requested).map(pkg => {
        const name = `@fabric/${pkg}`;
        assert.ok(paths.has(name), `Missing tarball for ${name}`);
        return [name, `file:${paths.get(name)}`];
      }));
      if (manager === "pnpm") {
        // pnpm resolves transitive dependencies independently of the root's direct dependencies.
        writeFileSync(join(cwd, "pnpm-workspace.yaml"), `overrides: ${JSON.stringify(local)}\n`);
      } else {
        for (const [name, path] of Object.entries(local)) {
          if (manifest.devDependencies?.[name]) manifest.devDependencies[name] = path;
          else manifest.dependencies[name] = path;
        }
      }
      writeFileSync(join(cwd, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
      const options = { cwd, env: { ...env, FABRIC_HOME: join(cwd, ".fabric") }, timeout: 300_000 };
      const run = (args) => execFileSync(manager, args, { ...options, stdio: "inherit" });
      const capture = (args) => execFileSync(manager, args, { ...options, encoding: "utf8" });
      console.log(`\n== ${manager}: clean ${demo} project`);
      run(manager === "npm" ? ["install", "--no-audit", "--no-fund"] : ["install"]);
      const node = (source) => execFileSync(process.execPath, ["--input-type=module", "-e", source],
        { ...options, encoding: "utf8" }).trim();
      for (const name of requested) {
        const specifier = name === "@fabric/provider" ? "@fabric/provider/serve" : name;
        const resolved = node(`console.log(import.meta.resolve(${JSON.stringify(specifier)}))`);
        assert.match(relative(realpathSync(cwd), fileURLToPath(resolved)), /^node_modules\/.*\/dist\/src\/.*\.js$/);
      }
      if (demo === "hello") {
        const stdout = capture(["start"]);
        console.log(stdout.trim());
        assert.match(stdout, /^Linux .*$/m);
        remotes = dirname(dirname(fileURLToPath(node('console.log((await import("@fabric/cli")).manifestUrl().href)'))));
      } else if (demo === "application") {
        run(["run", "typecheck"]);
        run(["start"]);
        assert.equal(existsSync(join(cwd, "node_modules/@fabric/guest")), false);
      } else {
        run(["run", "test", ...(manager === "npm" ? ["--"] : []), remotes]);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tarballs = mkdtempSync(join(tmpdir(), "fabric-demo-tarballs-"));
  try {
    verifyInstalledDemos(packPackages(tarballs), process.argv[2]);
  } finally {
    rmSync(tarballs, { recursive: true, force: true });
  }
}

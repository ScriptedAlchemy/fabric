import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execute = promisify(execFile);
const json = async file => JSON.parse(await readFile(file, "utf8"));

async function installed() {
  const { packages } = await json("package-lock.json");
  for (const [path, entry] of Object.entries(packages).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (!path.startsWith("node_modules/") || entry.optional) continue;
    if (entry.link) {
      if (await realpath(path) !== resolve(entry.resolved)) throw new Error(`Wrong workspace link at ${path}`);
    } else {
      const actual = await json(join(path, "package.json"));
      if (actual.version !== entry.version) throw new Error(`Wrong lockfile version at ${path}`);
    }
    console.log(`${path} ${entry.link ? entry.resolved : entry.version}`);
  }
}

async function build() {
  const { stdout } = await execute(process.execPath, ["packages/cli/dist/cli/main.mjs", "--help"]);
  if (!stdout.includes("fabric span") || !stdout.includes("fabric bench")) throw new Error("The emitted CLI omitted commands");
  const wanted = { node: ["filesystem", "machine", "run", "sharedMemory"], web: ["filesystem", "machine"] };
  for (const [target, exposes] of Object.entries(wanted)) {
    const manifest = await json(`dist/${target}/mf-manifest.json`);
    const names = manifest.exposes.map(expose => expose.name).sort();
    if (JSON.stringify(names) !== JSON.stringify(exposes)) throw new Error(`Unexpected ${target} exposes: ${names.join(", ")}`);
    console.log(`${target} ${names.join(" ")}`);
  }
  const contract = await import(pathToFileURL(resolve("packages/contract/dist/src/span.js")).href);
  if (contract.spanExitCode({ status: 7 }) !== 7) throw new Error("The emitted contract returned the wrong status");
  console.log("cli commands and contract status 7");
}

async function tests(path) {
  const text = await readFile(path, "utf8");
  const fields = Object.fromEntries([...text.matchAll(/^# (tests|pass|fail|skipped|todo) (\d+)$/gm)].map(([, name, count]) => [name, Number(count)]));
  if (!fields.tests || fields.tests !== fields.pass || fields.fail !== 0 || fields.skipped !== 0 || fields.todo !== 0) {
    throw new Error(`Incomplete repository tests: ${JSON.stringify(fields)}`);
  }
  for (const match of text.matchAll(/^ok \d+ - (.+)$/gm)) console.log(match[1]);
  console.log(`passed ${fields.pass}`);
}

switch (process.argv[2]) {
  case "install": await installed(); break;
  case "build": await build(); break;
  case "tests": await tests(process.argv[3]); break;
  default: throw new Error("Expected install, build or tests");
}

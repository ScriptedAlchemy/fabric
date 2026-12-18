import { createHash } from "node:crypto";
import type { Shard } from "./vitest-plan.ts";

export function vitestCommand(command: readonly string[]): boolean {
  const offset = command[0] === "corepack" ? 1 : 0;
  return command.length === offset + 2 && command[offset] === "pnpm" && command[offset + 1] === "test";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const stayLocal = `unset FABRIC_SPAN_TARGET FABRIC_SPAN_COST
export FABRIC_SPAN=local CI=true pnpm_config_verify_deps_before_run=false`;

const discover = `
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function files() {
  const { scripts } = readJson("package.json");
  if (scripts?.test !== "vitest run" || Object.hasOwn(scripts, "pretest") || Object.hasOwn(scripts, "posttest")) return [];
  const { version } = readJson("node_modules/vitest/package.json");
  if (typeof version !== "string" || !version.startsWith("5.")) return [];

  const list = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json", "--configLoader=native"], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  if (list.stderr) process.stderr.write(list.stderr);
  if (list.status !== 0) return [];
  const rows = JSON.parse(list.stdout);
  if (!Array.isArray(rows)) return [];
  const names = new Set();
  const cwd = process.cwd();
  if (cwd === "/") return [];
  for (const { file } of rows) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return [];
    const name = path.relative(cwd, file);
    if (!name || name === ".." || name.startsWith("../") || path.isAbsolute(name) || names.has(name)) return [];
    names.add(name);
  }
  return [...names].map(file => [file, require("node:crypto").createHash("sha256").update(readFileSync(file)).digest("hex")]);
}

try {
  process.stdout.write(JSON.stringify(files()) + "\\n");
} catch {
  process.stdout.write("[]\\n");
}`;

export function vitestDiscovery(): string {
  return `${stayLocal}
exec node -e ${shellQuote(discover)}`;
}

const linkSiblings = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
let child = process.cwd();
for (let dir = dirname(child); dir !== "/"; child = dir, dir = dirname(dir)) {
  for (const name of fs.readdirSync(dir)) {
    const entry = join(dir, name);
    if (entry !== child) fs.symlinkSync(entry, join(process.env.TMPDIR, entry));
  }
}`;

export function vitestLaunch(command: readonly string[], shards: readonly Shard[], directory: string, sources: ReadonlyMap<string, string>): string {
  const expected = createHash("sha256").update(JSON.stringify([...sources.values()])).digest("hex");
  const check = `
const { createHash } = require("node:crypto");
const digest = data => createHash("sha256").update(data).digest("hex");
const files = ${JSON.stringify([...sources.keys()])};
const hashes = files.map(file => digest(require("node:fs").readFileSync(file)));
if (digest(JSON.stringify(hashes)) !== "${expected}") throw new Error("Vitest sources changed after discovery");
`;
  const worker = `set -eu
${stayLocal}
TMPDIR=$(mktemp -d /span-local/vitest.XXXXXXXX)
export TMPDIR
trap 'rm -rf "$TMPDIR"' 0
workspace="$TMPDIR$(pwd -P)"
mkdir -p "$workspace"
cp -a . "$workspace/"
node -e ${shellQuote(linkSiblings)}
cd "$workspace"
node -e ${shellQuote(check)}
"$@"`;

  const workerPath = shellQuote(directory + "/worker.sh");
  const lines = ["set -eu", stayLocal, `mkdir -m 700 ${shellQuote(directory)}`, `printf '%s' ${shellQuote(worker)} > ${workerPath}`, "set --"];
  for (const [index, { target, workers, args }] of shards.entries()) {
    const argv = [...command, "--reporter=default", "--reporter=json", `--outputFile.json=${directory}/${index}.json`,
      "--includeTaskLocation", "--no-cache", "--no-fsModuleCache", "--configLoader=native", `--maxWorkers=${workers}`, "--update=none", ...args];
    lines.push(`FABRIC_SPAN_TARGET=${shellQuote(target)} /bin/sh ${workerPath} ${argv.map(shellQuote).join(" ")} </dev/null &`,
      'set -- "$@" "$!"');
  }
  lines.push(`result=0
for pid do
  wait "$pid" || {
    status=$?
    if [ "$result" -eq 0 ]; then result=$status; fi
  }
done
exit "$result"`);
  return lines.join("\n");
}

export const maxBytes = 16 * 1024 * 1024;

export const readReports = `
const fs = require("node:fs");
let remaining = ${maxBytes};
const results = process.argv.slice(1).map(file => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || (remaining -= stat.size) < 0) throw new Error("Invalid or oversized Vitest report");
  const data = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < data.length) {
    const n = fs.readSync(fd, data, offset, data.length - offset);
    if (!n) throw new Error("Short Vitest report");
    offset += n;
  }
  fs.closeSync(fd);
  return JSON.parse(data);
});
process.stdout.write(JSON.stringify(results));`;

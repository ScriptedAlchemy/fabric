import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { root } from "./package-scope.mjs";

const modelDirectory = join(root, "test", "tla");
const modelOptions = new Map([["locks-records.tla.ts", ["-strictThrows"]]]);

export class TlaRunError extends Error {
  constructor(message, { model, status = null, signal = null, output = "", error } = {}) {
    super(message, error === undefined ? undefined : { cause: error });
    this.name = "TlaRunError";
    this.model = model;
    this.status = status;
    this.signal = signal;
    this.output = output;
  }
}

export function tlaModels(directory = modelDirectory) {
  return readdirSync(directory)
    .filter(name => name.endsWith(".tla.ts"))
    .sort()
    .map(name => join(directory, name));
}

function locateTla() {
  const packageFile = join(root, "test", "tla", "node_modules", "tla", "package.json");
  if (!existsSync(packageFile)) {
    throw new Error("TLA-ts is not installed. Run npm ci --prefix test/tla before npm run test:tla.");
  }
  const pkg = JSON.parse(readFileSync(packageFile, "utf8"));
  const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.tla;
  if (typeof entry !== "string") throw new Error("The installed tla package has no executable.");
  const executable = resolve(dirname(packageFile), entry);
  if (!existsSync(executable)) throw new Error(`The installed tla executable is missing: ${executable}`);
  return { executable, version: pkg.version };
}

function summary(output) {
  const lines = output.split(/\r?\n/).filter(line =>
    /Model checking completed|No error has been found|states generated|The depth of the complete/.test(line));
  return lines.length ? lines.join("\n") : output;
}

export function runTla(models = tlaModels(), { cwd = root, spawn = spawnSync, log = console.log, tla = locateTla() } = {}) {
  if (models.length === 0) throw new Error("No TLA-ts models were selected.");
  for (const model of models) {
    const absolute = resolve(cwd, model);
    if (!existsSync(absolute)) throw new TlaRunError(`TLA-ts model is missing: ${absolute}`, { model: absolute });
    const label = relative(cwd, absolute) || absolute;
    log(`Checking ${label}`);
    const runDirectory = mkdtempSync(join(tmpdir(), "fabric-tla-"));
    try {
      const extra = modelOptions.get(basename(absolute)) ?? [];
      const result = spawn(process.execPath, [tla.executable, absolute, "-noTE", "-workers", "1", ...extra], {
        cwd: runDirectory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd();
      if (result.error) {
        throw new TlaRunError(`Could not start TLA-ts for ${label}: ${result.error.message}`, { model: absolute, error: result.error, output });
      }
      if (result.signal) {
        throw new TlaRunError(`TLA-ts for ${label} was terminated by ${result.signal}`, { model: absolute, signal: result.signal, output });
      }
      if (result.status !== 0) {
        throw new TlaRunError(`TLA-ts failed for ${label} with exit status ${result.status}`, { model: absolute, status: result.status, output });
      }
      log(summary(output));
    } finally {
      rmSync(runDirectory, { recursive: true, force: true });
    }
  }
  return models;
}

if (import.meta.main) {
  try {
    const tla = locateTla();
    const requested = process.argv.slice(2);
    const models = requested.length ? requested.map(model => resolve(root, model)) : tlaModels();
    console.log(`TLA-ts ${tla.version} checking ${models.length} models`);
    runTla(models, { tla });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (error instanceof TlaRunError && error.output) console.error(error.output);
    process.exitCode = error instanceof TlaRunError && error.status !== null ? error.status : 1;
  }
}

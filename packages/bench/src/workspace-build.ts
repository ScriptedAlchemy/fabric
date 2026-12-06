import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sampleLocalHostLoad } from "./local-adapter.ts";
import { readLocalMachineIdentity } from "./machine-identity.ts";

const execute = promisify(execFile);
const entries = ["index", "membership", "membership-tls"];
const source = "packages/contract/src";
const staging = ".fabric-workspace-bench-";
const compiler = fileURLToPath(new URL("../../../node_modules/.bin/tsc", import.meta.url));
const typeRoots = dirname(dirname(fileURLToPath(import.meta.resolve("@types/node/package.json"))));

async function build(stage: string, index: number, warm: boolean) {
  const entrypoint = entries[index % entries.length];
  const dir = join(stage, `job-${index}`);
  const entry = join(dir, "entry.mts");
  const out = join(dir, "out");
  const built = join(out, dir, "entry.mjs");
  if (warm) {
    await readFile(join(dir, "tsconfig.tsbuildinfo"));
  } else {
    await mkdir(dir);
  }
  const version = warm ? 2 : 1;
  const module = relative(dir, join(source, `${entrypoint}.ts`));
  await writeFile(entry, `export * from "${module}";\nexport const buildVersion = ${version};\n`);
  try {
    await execute(compiler, [
      "--ignoreConfig", "--incremental", "--tsBuildInfoFile", join(dir, "tsconfig.tsbuildinfo"),
      "--rootDir", ".", "--outDir", out, "--module", "NodeNext", "--target", "es2024",
      "--types", "node", "--typeRoots", typeRoots, "--declaration", "--strict", "--skipLibCheck",
      "--rewriteRelativeImportExtensions", "--noEmitOnError", entry,
    ]);
  } catch (error) {
    const compilerOutput: unknown = error && typeof error === "object" && Reflect.get(error, "stdout");
    if (typeof compilerOutput === "string" && compilerOutput.trim()) process.stderr.write(compilerOutput);
    throw error;
  }

  const entryOutput = await readFile(built, "utf8");
  if (!entryOutput.includes(`export const buildVersion = ${version};`)) throw new Error("Compiler emitted a stale build entry");
  const modules = join(out, source);
  const files = (await readdir(modules)).sort();
  if (!files.includes(`${entrypoint}.js`) || !files.includes(`${entrypoint}.d.ts`)) {
    throw new Error(`Compiler omitted ${entrypoint} JavaScript or declarations`);
  }
  const proof = createHash("sha256");
  for (const file of files) {
    proof.update(file).update("\0").update(await readFile(join(modules, file))).update("\0");
  }
  proof.update(entryOutput).update("\0").update(await readFile(join(out, dir, "entry.d.mts")));
  console.log(proof.digest("hex"));
}

const [operation, stage, row] = process.argv.slice(2);
if (operation === "host") {
  const [identity, load, compilerVersion] = await Promise.all([
    readLocalMachineIdentity(), sampleLocalHostLoad(), execute(compiler, ["--version"]),
  ]);
  const toolchain = { node: process.versions.node, tsc: compilerVersion.stdout.trim().replace(/^Version /, "") };
  console.log(JSON.stringify({ name: "workspace", backends: ["process"], identity, load, toolchain }));
} else if (operation === "prepare") {
  console.log(await mkdtemp(staging));
} else {
  if (!stage || !/^\.fabric-workspace-bench-[a-zA-Z0-9]{6}$/.test(stage)) throw new Error("Invalid workspace build directory");
  if (operation === "clean") {
    await rm(stage, { recursive: true, force: true });
  } else {
    if ((operation !== "cold" && operation !== "warm") || !row || !/^(?:[0-9]|1[0-9]|2[0-3])$/.test(row)) {
      throw new Error("Invalid workspace build job");
    }
    await build(stage, Number(row), operation === "warm");
  }
}

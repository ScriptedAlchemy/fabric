import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseGuestPlatform } from "@fabric/contract";
import { errorMessage } from "@fabric/contract/wire";
import { buildImage } from "./container-image.ts";
import type { ImageRecipe } from "./container-image.ts";
import { UsageError } from "./usage.ts";

/** Import a trusted recipe module. Only `fabric image build` calls this. Its default export is a recipe or a function that returns one. */
export async function loadRecipe(file: string): Promise<ImageRecipe> {
  let loaded: { default?: unknown };
  try {
    loaded = await import(/* webpackIgnore: true */ pathToFileURL(resolve(file)).href);
  } catch (error) {
    throw new UsageError(`Could not load the recipe ${file}: ${errorMessage(error)}`);
  }
  const exported = loaded.default;
  if (exported === undefined) throw new UsageError(`${file} has no default export. Use export default { from: "ubuntu:24.04", setup(image) { ... } }.`);
  const recipe = typeof exported === "function" ? await exported() : exported;
  if (!recipe || typeof recipe !== "object") throw new UsageError(`The default export of ${file} must be a recipe object or a function that returns one.`);
  return recipe as ImageRecipe;
}

const quote = (value: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

export async function imageCommand(args: string[], signal: AbortSignal, help: () => void) {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined) {
    help();
    return 0;
  }
  if (subcommand !== "build") throw new UsageError(`Unknown image command "${subcommand}". Use fabric image build RECIPE.mjs --out PATH.`);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
    options: { out: { type: "string" }, platform: { type: "string" }, replace: { type: "boolean" }, json: { type: "boolean" } } });
  const [recipeFile, ...extra] = positionals;
  if (!recipeFile || extra.length) throw new UsageError("Usage: fabric image build RECIPE.mjs --out PATH [--platform linux/ARCH] [--replace] [--json]");
  if (!values.out) throw new UsageError("fabric image build needs --out PATH for the saved tar.");
  if (values.platform !== undefined && !parseGuestPlatform(values.platform).ok) {
    throw new UsageError("--platform needs linux/ARCH, such as linux/arm64 or linux/amd64.");
  }
  const recipe = await loadRecipe(recipeFile);
  const platform = values.platform as `linux/${string}` | undefined;
  const built = await buildImage(platform ? { ...recipe, platform } : recipe, {
    out: values.out, signal, replace: values.replace === true, directory: dirname(resolve(recipeFile)),
    onOutput: chunk => { process.stderr.write(chunk); },
  }).catch(error => { throw error instanceof TypeError ? new UsageError(error.message) : error; });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(built)}\n`);
    return 0;
  }
  const flags = [...(built.user ? ["--user", quote(built.user)] : []), ...(built.cwd ? ["--cwd", quote(built.cwd)] : []),
    ...Object.entries(built.env).flatMap(([key, value]) => ["--env", quote(`${key}=${value}`)])];
  process.stdout.write(`Saved ${built.archive}\nSHA-256 ${built.sha256}\n${built.bytes} bytes, ${built.platform}, from ${built.base.reference} ${built.base.identity}\n` +
    `Run it with\n  fabric run --root ${quote(built.archive)}${flags.length ? ` ${flags.join(" ")}` : ""} -- COMMAND\n`);
  return 0;
}

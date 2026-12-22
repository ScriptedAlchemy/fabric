import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";

const load = createRequire(import.meta.url);
// Source in a checkout, JavaScript in an installed package.
const guest = join(import.meta.dirname, "machine-guest" + extname(import.meta.filename));

/**
 * Takes the call and then the bundle from stdin, so that a job needs nothing from the submitter but its own input. The
 * bundle goes to a file as it arrives, and runs only if it has the digest the caller computed.
 */
const start = `const { createHash } = await import("node:crypto"), { mkdtemp, open } = await import("node:fs/promises");
const { tmpdir } = await import("node:os"), { join } = await import("node:path");
const path = join(await mkdtemp(join(tmpdir(), "fabric-call-")), "fabric-call.mjs");
const file = await open(path, "wx"), hash = createHash("sha256"), line = [];
for await (let chunk of process.stdin) {
  if (globalThis.fabricCall === undefined) {
    const end = chunk.indexOf(10);
    line.push(end < 0 ? chunk : chunk.subarray(0, end));
    if (end < 0) continue;
    globalThis.fabricCall = Buffer.concat(line).toString();
    chunk = chunk.subarray(end + 1);
  }
  hash.update(chunk);
  await file.writeFile(chunk);
}
await file.close();
if (hash.digest("hex") !== process.argv[1]) throw new Error("The bundle on this machine is not the one that was sent.");
process.argv.splice(1);
await import(path);`;

export const startCommand = (digest: string) => ["node", "--input-type=module", "-e", start, digest] as const;

/** One file with the module, what it imports and the code that answers a call. Building it runs none of the module. */
export async function bundleMachine(entry: string, directory: string): Promise<Buffer> {
  const { rspack }: typeof import("@rspack/core") = load("@rspack/core");
  const main = `import { fileURLToPath } from "node:url";
import { serve } from ${JSON.stringify(guest)};
await serve(() => import(${JSON.stringify(entry)}), fileURLToPath(import.meta.url));
`;
  await new Promise<void>((resolve, reject) => {
    rspack({
      context: dirname(entry), entry: { main: "data:text/javascript," + encodeURIComponent(main) },
      mode: "production", target: "node24", devtool: false,
      resolve: {
        extensions: [".ts", ".mts", ".cts", ".mjs", ".js", ".cjs", ".json"],
        extensionAlias: { ".js": [".js", ".ts"], ".mjs": [".mjs", ".mts"], ".cjs": [".cjs", ".cts"] },
      },
      module: {
        // The module runs elsewhere, so its own URL is the bundle's there and not a path on this computer.
        parser: { javascript: { importMeta: false, url: false, dynamicImportMode: "eager" } },
        rules: [{
          test: /\.[cm]?ts$/, loader: "builtin:swc-loader",
          options: { jsc: { parser: { syntax: "typescript" }, target: "es2024" } },
        }],
      },
      // Names in stack traces stay readable.
      optimization: { minimize: false, splitChunks: false },
      output: { path: directory, filename: "[name].mjs", module: true, chunkFormat: "module" },
    }, (error, stats) => {
      if (error) reject(error);
      else if (!stats || stats.hasErrors()) {
        reject(new Error(`Cannot bundle ${entry}.\n${stats?.toString({ all: false, errors: true }) ?? "Rspack returned no result."}`));
      } else resolve();
    });
  });
  return readFile(join(directory, "main.mjs"));
}

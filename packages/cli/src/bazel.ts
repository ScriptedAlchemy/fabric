import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { bazelDir as directory, mainModule, version } from "./build-dir.ts";

export async function serveBazel(args: string[], signal: AbortSignal): Promise<number> {
  const key = process.platform + "-" + process.arch;
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  }));
  const binary = join(directory, key);
  if (!manifest[key]) throw new Error("No Bazel helper for " + key);
  if (createHash("sha256").update(await readFile(binary)).digest("hex") !== manifest[key]) {
    throw new Error("Bazel helper checksum mismatch for " + key);
  }
  signal.throwIfAborted();
  const child = spawn(binary, args, { stdio: "inherit", env: {
    ...process.env, FABRIC_BAZEL_CLI: mainModule, FABRIC_BAZEL_VERSION: version,
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
  } });
  const stop = () => child.kill("SIGTERM");
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => resolve(code ?? 1));
    });
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

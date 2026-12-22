import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { maxJobInputs, parseJobInputName, parseJobInputs } from "@fabric/contract";
import type { JobInput, JobInputName } from "@fabric/contract";
import { errorMessage, field } from "@fabric/contract/wire";
import { removeTree } from "./environment-store.ts";
import { withdrawalConfirmed } from "./share.ts";
import { stagingScratch } from "./staging.ts";
import { UsageError } from "./usage.ts";

/** A file named by --input, before anything has read it. */
export interface RequestedInput {
  readonly name: JobInputName;
  readonly path: string;
}

/**
 * Read `--input [NAME=]FILE` values. The name defaults to the file's own. Text before the first `=` is a name only
 * when it holds no slash, so `./a=b` names a file.
 */
export function parseInputs(values: readonly string[]): RequestedInput[] {
  if (values.length > maxJobInputs) {
    throw new UsageError(`A job takes at most ${maxJobInputs} inputs. Share a directory with fabric share --snapshot and mount it.`);
  }
  const seen = new Set<string>();
  return values.map(value => {
    const equals = value.indexOf("=");
    const named = equals >= 0 && !value.slice(0, equals).includes("/");
    const path = named ? value.slice(equals + 1) : value;
    if (!path || path.includes("\0")) throw new UsageError("--input needs [NAME=]FILE.");
    const given = named ? value.slice(0, equals) : basename(resolve(path));
    const name = parseJobInputName(given);
    if (!name.ok) {
      throw new UsageError(`--input cannot name a guest file ${JSON.stringify(given)}. Choose a name of letters, digits, dots, underscores or hyphens with --input NAME=${path}.`);
    }
    // Compared without case, because a case-insensitive filesystem would stage the two as one file.
    const key = name.value.toLowerCase();
    if (seen.has(key)) throw new UsageError(`--input names ${name.value} twice. Give one of them another name with --input NAME=FILE.`);
    seen.add(key);
    return { name: name.value, path };
  });
}

/** Refuse a missing file or a directory before a job is recorded. */
export async function checkInputs(requested: readonly RequestedInput[]) {
  for (const { path } of requested) {
    const info = await stat(path).catch(error => {
      if (field(error, "code") === "ENOENT" || field(error, "code") === "ENOTDIR") throw new UsageError(`--input found no file at ${path}.`);
      throw new UsageError(`--input cannot read ${path}. ${errorMessage(error)}`);
    });
    if (!info.isFile()) {
      throw new UsageError(`--input needs a file and ${path} is not one. Share a directory with fabric share --snapshot and mount it.`);
    }
  }
}

export interface StagedInputs {
  /** A private directory holding one read-only file for each input. */
  readonly directory: string;
  readonly inputs: readonly JobInput[];
  /** The export that carries the files to a fleet guest, and the ID that confirms its withdrawal. */
  readonly export: { readonly name: string; readonly publication: string };
  /**
   * Remove the staged files. When they were `exported`, the home's provider must first confirm that the export is
   * withdrawn. Returns the directory when it was kept.
   */
  discard(exported?: boolean): Promise<string | undefined>;
}

async function digest(path: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  await using file = await open(path);
  for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 1 << 20, signal }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Copy each input into private staging under `home` and hash the copy, so that the digest describes the bytes the job
 * reads even when the original changes afterwards.
 */
export async function stageInputs(home: string, job: string, requested: readonly RequestedInput[], signal: AbortSignal, parent?: string): Promise<StagedInputs> {
  await checkInputs(requested);
  const scratch = parent ? await mkdtemp(join(parent, "job-")) : await stagingScratch(home, "inputs");
  const directory = join(scratch, "files");
  const name = "inputs-" + job;
  const publication = randomUUID();
  const discard = async (exported = false) => {
    if (exported && !await withdrawalConfirmed(home, name, publication)) return scratch;
    await removeTree(scratch);
  };
  try {
    await mkdir(directory, { mode: 0o700 });
    const staged = [];
    for (const input of requested) {
      signal.throwIfAborted();
      const target = join(directory, input.name);
      await copyFile(input.path, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      // Whoever the guest command runs as can read its inputs. The staging root above stays private to this user.
      await chmod(target, 0o444);
      staged.push({ name: input.name, ...await digest(target, signal) });
    }
    await chmod(directory, 0o555);
    const inputs = parseJobInputs(staged);
    if (!inputs.ok) throw new Error(`Invalid staged inputs at ${inputs.error.path}. ${inputs.error.message}`);
    return { directory, inputs: inputs.value, export: { name, publication }, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

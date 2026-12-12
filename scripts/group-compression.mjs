import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { constants, lstatSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { parseExportName } from "@fabric/contract";

const archiveNames = new Map([
  ["pigz", ["linux-1.tar.gz", "linux-2.tar.gz", "linux-3.tar.gz"]],
  ["gzip", ["linux.tar.gz"]],
]);
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const chunkSize = 1 << 20;
const sha256Pattern = /^[a-f0-9]{64}$/;

function validRange(index, count) {
  return Number.isSafeInteger(index) && Number.isSafeInteger(count) && index >= 0 && index < count;
}

export function compressionScript(id, index, count, threads) {
  if (!archiveNames.has(id)) throw new Error(`Unknown compressor: ${id}`);
  if (!validRange(index, count)) throw new Error("Invalid compression range");
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error("Invalid compression thread count");
  const commands = archiveNames.get(id).map(name =>
    `compress_range ${id} -n ${id === "pigz" ? `-p ${threads} ` : ""}-c > "$out/${name}"`);
  return `unset GZIP PIGZ
compression_input=/opt/span/linux-6.12.120.tar
test -f "$compression_input"
compression_size=$(stat -c %s -- "$compression_input")
compression_width=$((compression_size / ${count}))
compression_remainder=$((compression_size % ${count}))
if [ ${index} -lt "$compression_remainder" ]; then
  compression_offset=$((${index} * (compression_width + 1)))
  compression_length=$((compression_width + 1))
else
  compression_offset=$((${index} * compression_width + compression_remainder))
  compression_length=$compression_width
fi
compress_range() {
  rm -f -- "$scratch/compression-read-ok"
  (
    if ! LC_ALL=C dd if="$compression_input" bs=1M iflag=skip_bytes,count_bytes,fullblock \\
      skip="$compression_offset" count="$compression_length" 2>"$scratch/compression-dd.log"; then
      cat "$scratch/compression-dd.log" >&2
      exit 1
    fi
    compression_transfer=$(tail -n 1 "$scratch/compression-dd.log")
    if [ "\${compression_transfer%% *}" != "$compression_length" ]; then
      printf '%s\\n' 'Compression range read was short' >&2
      exit 1
    fi
    : > "$scratch/compression-read-ok"
  ) | "$@"
  test -f "$scratch/compression-read-ok"
}
${commands.join("\n")}`;
}

function orderedParts(parts) {
  if (!Array.isArray(parts)) throw new Error("Expected an ordered array of compression parts");
  const byJob = new Map();
  const ids = new Set();
  for (const part of parts) {
    const { id, job, index, count } = part ?? {};
    if (!parseExportName(id).ok || !archiveNames.has(job) || !validRange(index, count)) {
      throw new Error("Invalid compression part");
    }
    const key = id.toLowerCase();
    if (ids.has(key)) throw new Error(`Duplicate compression part ID: ${id}`);
    ids.add(key);
    if (!byJob.has(job)) byJob.set(job, { count, ids: [] });
    const group = byJob.get(job);
    if (count !== group.count || index !== group.ids.length) {
      throw new Error(`Invalid compression coverage or order for ${job} at index ${index}`);
    }
    group.ids.push(id);
  }
  for (const job of archiveNames.keys()) {
    const group = byJob.get(job);
    if (!group || group.ids.length !== group.count) throw new Error(`Incomplete compression coverage for ${job}`);
  }
  return byJob;
}

function contains(directory, path) {
  const suffix = relative(directory, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

async function requireNew(directory) {
  const info = await lstat(directory).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info) throw new Error(`Compression destination already exists: ${directory}`);
}

function publishDirectory(stage, destination) {
  // An exclusive rename also protects an empty directory created during verification.
  // Run it in the same event-loop turn as the final cancellation check.
  if (process.platform === "darwin") {
    const script = `ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run([source, target]) { return $.renamex_np(source, target, 4); }`;
    const stdout = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, stage, destination],
      { encoding: "utf8" });
    if (stdout.trim() === "0") return;
  } else {
    // Both paths are in the same directory, so GNU mv uses a same-filesystem rename.
    try {
      execFileSync("mv", ["--no-clobber", "--no-target-directory", "--", stage, destination], { stdio: "pipe" });
    } catch (error) {
      if (!lstatSync(destination, { throwIfNoEntry: false })) throw error;
    }
    if (!lstatSync(stage, { throwIfNoEntry: false })) return;
  }
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    throw new Error(`Compression destination already exists: ${destination}`);
  }
  throw new Error(`Could not publish compression output at ${destination}`);
}

async function partDirectory(directory, id, destination, stage) {
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Nonregular compression part directory: ${id}`);
  const source = await realpath(directory);
  if (contains(source, destination) || contains(destination, source) ||
      contains(source, stage) || contains(stage, source)) {
    throw new Error("Compression destination must be separate from the part directory");
  }
  return source;
}

function partDigests(outputs, names, id) {
  if (!Array.isArray(outputs)) throw new Error(`Missing verified compression outputs for ${id}`);
  const digests = new Map();
  for (const { path, sha256 } of outputs) {
    if (!names.includes(path)) continue;
    if (digests.has(path)) throw new Error(`Duplicate verified compression output for ${id}/${path}`);
    if (typeof sha256 !== "string" || !sha256Pattern.test(sha256)) {
      throw new Error(`Invalid verified compression SHA-256 for ${id}/${path}`);
    }
    digests.set(path, sha256);
  }
  for (const name of names) {
    if (!digests.has(name)) throw new Error(`Missing verified compression output for ${id}/${name}`);
  }
  return digests;
}

async function* partBytes(groups, ids, name, signal) {
  for (const id of ids) {
    const group = groups.get(id);
    await group.available.promise;
    signal.throwIfAborted();
    const directory = await group.directory();
    signal.throwIfAborted();
    const file = await open(join(directory, name), noFollow);
    const raw = group.digests && createHash("sha256");
    try {
      const info = await file.stat();
      if (!info.isFile() || !info.size) throw new Error(`Nonregular or empty compression part: ${id}/${name}`);
      signal.throwIfAborted();
      for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: chunkSize, signal })) {
        raw?.update(chunk);
        yield chunk;
      }
    } finally {
      await file.close();
    }
    if (raw && raw.digest("hex") !== group.digests.get(name)) {
      throw new Error(`Raw SHA-256 mismatch for ${id}/${name}`);
    }
    if (--group.remaining === 0) group.consumed.resolve();
  }
}

async function writeArchive(path, key, expected, parts, signal) {
  const compressed = createHash("sha256");
  const decoded = createHash("sha256");
  const archive = await open(path, "wx");
  const gunzip = createGunzip({ chunkSize, writableHighWaterMark: 1 });
  const verification = pipeline(gunzip, async chunks => {
    for await (const chunk of chunks) decoded.update(chunk);
  }, { signal });
  verification.catch(() => {});
  let bytes = 0;
  try {
    for await (const chunk of parts) {
      signal.throwIfAborted();
      compressed.update(chunk);
      bytes += chunk.length;
      // Drain each chunk so Gunzip's input count can detect ignored zero padding before waiting for another part.
      const drained = once(gunzip, "drain", { signal });
      gunzip.write(chunk);
      const writes = await Promise.allSettled([archive.writeFile(chunk), drained]);
      const failed = writes.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      if (gunzip.bytesWritten !== bytes) throw new Error(`Unexpected trailing bytes in ${key}`);
    }
    gunzip.end();
    await verification;
    const decodedSha256 = decoded.digest("hex");
    if (decodedSha256 !== expected) throw new Error(`Decoded SHA-256 mismatch for ${key}: ${decodedSha256}`);
    return { key, sha256: compressed.digest("hex"), decodedSha256, bytes };
  } finally {
    gunzip.destroy();
    await verification.catch(() => {});
    await archive.close();
  }
}

async function compressionPipeline({ parts, destination, expected, signal }, output) {
  signal?.throwIfAborted();
  if (typeof destination !== "string" || !isAbsolute(destination)) {
    throw new Error("Compression destination must use an absolute path");
  }
  const byJob = orderedParts(parts);
  const archives = [];
  for (const [job, names] of archiveNames) {
    for (const name of names) {
      const key = `${job}/${name}`;
      const sha256 = expected?.get(key);
      if (typeof sha256 !== "string" || !sha256Pattern.test(sha256)) {
        throw new Error(`Missing or invalid expected compression SHA-256 for ${key}`);
      }
      archives.push({ job, name, key, sha256 });
    }
  }
  destination = resolve(destination);
  if (output !== undefined) {
    output = resolve(output);
    if (!(await lstat(output)).isDirectory()) throw new Error("Expected a real CLI output directory");
    output = await realpath(output);
  }
  const parent = await realpath(dirname(destination));
  destination = join(parent, basename(destination));
  if (output !== undefined && (contains(output, destination) || contains(destination, output))) {
    throw new Error("Compression destination must be separate from the CLI output");
  }
  await requireNew(destination);
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(parent, ".group-compression-"));
  try {
    for (const job of archiveNames.keys()) await mkdir(join(stage, job));
    signal?.throwIfAborted();
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }

  const controller = new AbortController();
  const stopped = controller.signal;
  const groups = new Map();
  for (const [job, { ids }] of byJob) {
    const names = archiveNames.get(job);
    for (const id of ids) {
      groups.set(id, { names, remaining: names.length,
        available: Promise.withResolvers(), consumed: Promise.withResolvers() });
    }
  }
  let abortListener, cleanup, finishing;
  let committed = false;
  const work = Promise.all(archives.map(({ job, name, key, sha256 }) => {
    const bytes = partBytes(groups, byJob.get(job).ids, name, stopped);
    return writeArchive(join(stage, key), key, sha256, bytes, stopped).catch(error => {
      cancel(error);
    });
  }));

  function removeStage() {
    return cleanup ??= (async () => {
      try {
        await work;
        await rm(stage, { recursive: true, force: true });
      } finally {
        abortListener?.[Symbol.dispose]();
      }
    })();
  }

  function cancel(reason) {
    if (committed || stopped.aborted) return;
    controller.abort(reason);
    for (const group of groups.values()) {
      group.available.resolve();
      group.consumed.resolve();
    }
    removeStage().catch(() => {});
  }

  if (signal) abortListener = addAbortListener(signal, () => cancel(signal.reason));

  async function accept(id, directory, outputs) {
    if (finishing) throw new Error("Compression assembly is already finishing");
    try {
      stopped.throwIfAborted();
      const group = groups.get(id);
      if (!group) throw new Error(`Unknown compression part ID: ${id}`);
      if (group.directory) throw new Error(`Compression part already accepted: ${id}`);
      if (typeof directory !== "string" || !isAbsolute(directory)) {
        throw new Error(`Compression part directory must be absolute: ${id}`);
      }
      group.digests = output === undefined ? partDigests(outputs, group.names, id) : undefined;
      let source;
      group.directory = () => source ??= partDirectory(resolve(directory), id, destination, stage);
      group.available.resolve();
      await group.consumed.promise;
      stopped.throwIfAborted();
    } catch (error) {
      cancel(error);
      await removeStage();
      throw stopped.reason;
    }
  }

  async function verify() {
    try {
      stopped.throwIfAborted();
      const missing = [...groups].filter(([, group]) => !group.directory).map(([id]) => id);
      if (missing.length) throw new Error(`Missing compression parts: ${missing.join(", ")}`);
      const results = await work;
      stopped.throwIfAborted();
      return results;
    } catch (error) {
      cancel(error);
      await removeStage();
      throw stopped.reason;
    }
  }

  async function complete() {
    try {
      const results = await verify();
      stopped.throwIfAborted();
      publishDirectory(stage, destination);
      committed = true;
      return results;
    } catch (error) {
      cancel(error);
      await removeStage();
      throw stopped.reason;
    } finally {
      abortListener?.[Symbol.dispose]();
    }
  }

  if (output !== undefined) {
    for (const id of groups.keys()) accept(id, join(output, id)).catch(() => {});
  }
  return {
    accept,
    verify,
    finish: () => finishing ??= complete(),
    async abort() {
      if (committed) return;
      cancel(new DOMException("Compression assembly aborted", "AbortError"));
      await removeStage();
    },
  };
}

export async function createCompressionPipeline(options) {
  return compressionPipeline(options);
}

export async function assembleCompression({ output, ...options }) {
  options.signal?.throwIfAborted();
  if (typeof output !== "string" || !isAbsolute(output) ||
      typeof options.destination !== "string" || !isAbsolute(options.destination)) {
    throw new Error("Compression output and destination must be absolute paths");
  }
  const assembly = await compressionPipeline(options, output);
  return assembly.finish();
}

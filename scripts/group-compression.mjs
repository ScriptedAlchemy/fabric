import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { parseExportName } from "@fabric/contract";

const archiveNames = new Map([
  ["pigz", ["linux-1.tar.gz", "linux-2.tar.gz", "linux-3.tar.gz"]],
  ["gzip", ["linux.tar.gz"]],
]);
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const exec = promisify(execFile);
const chunkSize = 1 << 20;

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

async function publishDirectory(stage, destination) {
  // An exclusive rename also protects an empty directory created during verification.
  if (process.platform === "darwin") {
    const script = `ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run([source, target]) { return $.renamex_np(source, target, 4); }`;
    const { stdout } = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, stage, destination]);
    if (stdout.trim() === "0") return;
  } else {
    // Both paths are in the same directory, so GNU mv uses a same-filesystem rename.
    await exec("mv", ["--no-clobber", "--no-target-directory", "--", stage, destination])
      .catch(async error => { await requireNew(destination); throw error; });
    const stageInfo = await lstat(stage).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stageInfo) return;
  }
  await requireNew(destination);
  throw new Error(`Could not publish compression output at ${destination}`);
}

async function* partBytes(output, ids, name, signal) {
  for (const id of ids) {
    signal?.throwIfAborted();
    const directory = join(output, id);
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Nonregular compression part directory: ${id}`);
    const path = join(directory, name);
    const file = await open(path, noFollow);
    try {
      const info = await file.stat();
      if (!info.isFile() || !info.size) throw new Error(`Nonregular or empty compression part: ${id}/${name}`);
      yield* file.createReadStream({ autoClose: false, highWaterMark: chunkSize, signal });
    } finally {
      await file.close();
    }
  }
}

async function verifyArchive(path, key, expected, signal) {
  const compressed = createHash("sha256");
  const decoded = createHash("sha256");
  const gunzip = createGunzip({ chunkSize });
  let bytes = 0;
  await pipeline(createReadStream(path, { highWaterMark: chunkSize, signal }), async function* (chunks) {
    for await (const chunk of chunks) {
      compressed.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }, gunzip, async chunks => {
    for await (const chunk of chunks) decoded.update(chunk);
  }, { signal }).catch(error => {
    // Gunzip can end its input early at gzip zero padding.
    if (error.code !== "ABORT_ERR" || signal?.aborted || gunzip.bytesWritten === bytes) throw error;
  });
  if (gunzip.bytesWritten !== bytes) throw new Error(`Unexpected trailing bytes in ${key}`);
  const decodedSha256 = decoded.digest("hex");
  if (decodedSha256 !== expected) throw new Error(`Decoded SHA-256 mismatch for ${key}: ${decodedSha256}`);
  return { key, sha256: compressed.digest("hex"), decodedSha256, bytes };
}

export async function assembleCompression({ output, parts, destination, expected, signal }) {
  signal?.throwIfAborted();
  if (typeof output !== "string" || typeof destination !== "string" ||
      !isAbsolute(output) || !isAbsolute(destination)) {
    throw new Error("Compression output and destination must be absolute paths");
  }
  const byJob = orderedParts(parts);
  const archives = [];
  for (const [job, names] of archiveNames) {
    for (const name of names) {
      const key = `${job}/${name}`;
      const sha256 = expected?.get(key);
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error(`Missing or invalid expected compression SHA-256 for ${key}`);
      }
      archives.push({ job, name, key, sha256 });
    }
  }
  output = resolve(output);
  destination = resolve(destination);
  if (!(await lstat(output)).isDirectory()) throw new Error("Expected a real CLI output directory");
  output = await realpath(output);
  const parent = await realpath(dirname(destination));
  destination = join(parent, basename(destination));
  if (contains(output, destination) || contains(destination, output)) {
    throw new Error("Compression destination must be separate from the CLI output");
  }
  await requireNew(destination);
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(parent, ".group-compression-"));
  let published = false;
  try {
    for (const job of archiveNames.keys()) await mkdir(join(stage, job));
    const results = await Promise.allSettled(archives.map(async ({ job, name, key, sha256 }) => {
      signal?.throwIfAborted();
      const path = join(stage, key);
      await pipeline(partBytes(output, byJob.get(job).ids, name, signal),
        createWriteStream(path, { flags: "wx" }), { signal });
      return verifyArchive(path, key, sha256, signal);
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    signal?.throwIfAborted();
    await publishDirectory(stage, destination);
    published = true;
    return results.map(result => result.value);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (!published) await rm(stage, { recursive: true, force: true });
  }
}

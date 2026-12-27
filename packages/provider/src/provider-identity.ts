import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { certificateIdentity } from "@fabric/contract/membership-tls";
import { decodeJsonText } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { cacheDirectory } from "@fabric/guest/native";

const execute = promisify(execFile);

export function fabricHome() {
  return resolve(process.env.FABRIC_HOME || join(homedir(), ".fabric"));
}

/** What this user's providers on this machine keep for jobs, whichever Fabric home they run from. */
export function machineDirectory() {
  return resolve(process.env.FABRIC_MACHINE_DIR || join(cacheDirectory(), "machine"));
}

/** Where all of this user's providers on this machine share the images they fetch by digest. */
export const machineImages = () => join(machineDirectory(), "images");

export async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await stat(directory)).mode & 0o077) throw new Error(`Fabric state directory must be owner-only: ${directory}`);
}

export async function privateRead(file: string) {
  const info = await stat(file);
  if (info.mode & 0o077) throw new Error(`Fabric state file must be owner-only: ${file}`);
  return readFile(file);
}

export async function privateWrite(file: string, data: string, create = false) {
  const temporary = join(dirname(file), `.fabric-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    if (create) await link(temporary, file);
    else await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function providerIdentity(directory = fabricHome()) {
  await privateDirectory(directory);
  // The record only helps to find the home later, so a machine that cannot hold it loses nothing else.
  await recordHome(directory).catch(() => {});
  const file = join(directory, "identity.pem");
  let pem: string;
  try {
    pem = (await privateRead(file)).toString("utf8");
  } catch (error) {
    if (field(error, "code") !== "ENOENT") throw error;
    // openssl writes to files in a private scratch directory: on Linux, Node gives a child a socket for
    // stdout, and openssl cannot open /dev/stdout on a socket.
    const scratch = await mkdtemp(join(directory, ".identity-"));
    let generated: string;
    try {
      await execute("openssl", [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-keyout", join(scratch, "key.pem"), "-out", join(scratch, "cert.pem"), "-subj", "/CN=Fabric", "-days", "3650",
      ]);
      generated = (await readFile(join(scratch, "key.pem"), "utf8")) + (await readFile(join(scratch, "cert.pem"), "utf8"));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    try { await privateWrite(file, generated, true); }
    catch (error) { if (field(error, "code") !== "EEXIST") throw error; }
    pem = (await privateRead(file)).toString("utf8");
  }
  return parseIdentity(pem);
}

const homeRecords = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "fabric", "homes");

const homeRecord = (home: string) => join(homeRecords(), `${createHash("sha256").update(home).digest("hex")}.json`);

/** Every home Fabric recorded as this user on this machine, with its last use. The home itself may be gone. */
export async function recordedHomes() {
  const homes: { path: string; used: number; record: string }[] = [];
  const names = await readdir(homeRecords()).catch(error => {
    if (field(error, "code") === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    const record = join(homeRecords(), name);
    // Another process can drop a record meanwhile.
    const [text, info] = await Promise.all([readFile(record, "utf8"), stat(record)]).catch(() => []);
    if (!text || !info) continue;
    const value = decodeJsonText(text);
    const path = value.ok ? field(value.value, "home") : undefined;
    if (typeof path !== "string" || homeRecord(path) !== record) continue;
    homes.push({ path, used: info.mtimeMs, record });
  }
  return homes;
}

/** Remember a home, so that `fabric storage` finds it when nothing else names it any more. */
async function recordHome(directory: string) {
  const home = await realpath(directory);
  const record = homeRecord(home);
  const now = new Date();
  try { return await utimes(record, now, now); }
  catch (error) { if (field(error, "code") !== "ENOENT") throw error; }
  await privateDirectory(homeRecords());
  await privateWrite(record, JSON.stringify({ home }) + "\n");
  for (const { path, record: old } of await recordedHomes()) {
    if (await lstat(path).then(() => false, error => field(error, "code") === "ENOENT")) await rm(old, { force: true });
  }
}

export async function readProviderIdentity(directory: string) {
  return parseIdentity((await privateRead(join(directory, "identity.pem"))).toString("utf8"));
}

function parseIdentity(pem: string) {
  const key = /-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]+?-----END (?:EC )?PRIVATE KEY-----/.exec(pem)?.[0];
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0];
  if (!key || !cert) throw new Error("Fabric identity is missing its TLS key or certificate");
  return { id: certificateIdentity(cert), key, cert };
}

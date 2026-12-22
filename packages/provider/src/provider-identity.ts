import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { certificateIdentity } from "@fabric/contract/membership-tls";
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

export async function readProviderIdentity(directory: string) {
  return parseIdentity((await privateRead(join(directory, "identity.pem"))).toString("utf8"));
}

function parseIdentity(pem: string) {
  const key = /-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]+?-----END (?:EC )?PRIVATE KEY-----/.exec(pem)?.[0];
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0];
  if (!key || !cert) throw new Error("Fabric identity is missing its TLS key or certificate");
  return { id: certificateIdentity(cert), key, cert };
}

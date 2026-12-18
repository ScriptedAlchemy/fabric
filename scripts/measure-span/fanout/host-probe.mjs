import { execFileSync } from "node:child_process";
import { shellQuote } from "../../shell-quote.mjs";

const fields = ["host", "kernel", "arch", "pageSize", "thp", "load", "bootId", "onlineCpus", "image", "initramfs", "manifest"];
const positiveInteger = /^[1-9]\d*$/;
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const loadAverage = /^\d+\.\d+ \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+$/;
const validators = {
  host: /^[\w.-]+$/,
  kernel: /^[\w.+-]+$/,
  arch: /^[\w-]+$/,
  pageSize: positiveInteger,
  thp: /^(?:unknown|(?:\[?(?:always|madvise|never)\]?)(?: \[?(?:always|madvise|never)\]?)*)$/,
  load: loadAverage,
  bootId: uuid,
  onlineCpus: positiveInteger,
  image: hash,
  initramfs: hash,
  manifest: hash,
};

export function parseHostProbe(text) {
  const result = {};
  for (const line of text.replace(/\n$/, "").split("\n")) {
    const separator = line.indexOf("=");
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (separator < 1 || !fields.includes(key) || Object.hasOwn(result, key) || !validators[key].test(value)) {
      throw new Error("Host probe returned a malformed, duplicate, or unexpected field.");
    }
    result[key] = value;
  }
  const missing = fields.filter(field => !Object.hasOwn(result, field));
  if (missing.length) throw new Error(`Host probe is missing ${missing.join(", ")}.`);
  return result;
}

export function hostProbe(build, peer) {
  const directory = shellQuote(`${build}/build/native-vm/arm64`);
  const script = `set -euo pipefail
printf 'host='; hostname
printf 'kernel='; uname -r
printf 'arch='; uname -m
printf 'pageSize='; getconf PAGESIZE
printf 'thp='; cat /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null || echo unknown
printf 'load='; cat /proc/loadavg
printf 'bootId='; cat /proc/sys/kernel/random/boot_id
printf 'onlineCpus='; nproc
printf 'image='; sha256sum -- ${directory}/Image | cut -d' ' -f1
printf 'initramfs='; sha256sum -- ${directory}/initramfs.cpio.gz | cut -d' ' -f1
printf 'manifest='; sha256sum -- ${directory}/manifest.json | cut -d' ' -f1
`;
  const options = { input: script, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] };
  try {
    const stdout = peer === undefined
      ? execFileSync("bash", ["-s"], options)
      : execFileSync("ssh", ["-o", "IdentityAgent=none", "-o", "BatchMode=yes", "--", peer, "bash -s"], options);
    return parseHostProbe(stdout);
  } catch (error) {
    const reason = Object.hasOwn(error, "status") ? `command exited with ${error.status ?? error.signal ?? "no status"}` : error.message;
    throw new Error(`Could not probe ${peer ?? "the local host"}: ${reason}`);
  }
}

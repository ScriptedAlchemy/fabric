import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { arch, cpus, loadavg, platform } from "node:os";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { hash, isSha256 } from "./derive.ts";
import type { Benchmark, Fabric, Provider } from "./types.ts";

const backend = "browser-wasm";
const name = "local";
const cpusRequested = 1;
const memoryMiB = 128;
const digest = "83ee47245398adee79bd9c0a8bc57b821e92aba10f5f9ade8a5d1fae4d8c4302";
const script = 'dd if=/dev/zero bs=1M count=32 2>/dev/null | sha256sum | cut -d " " -f 1';
const execute = promisify(execFile);

export async function browserProvider(available: boolean): Promise<Provider> {
  const system = platform();
  if (system !== "darwin" && system !== "linux") throw new Error(`Cannot read the host boot identity on ${system}`);
  const processors = cpus();
  const sysctl = async (key: string) => (await execute("sysctl", ["-n", key], { timeout: 2000 })).stdout.trim();
  const [bootId, model] = system === "darwin"
    ? await Promise.all([sysctl("kern.bootsessionuuid"), sysctl("hw.model")])
    : await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readFile("/sys/devices/virtual/dmi/id/product_name", "utf8").catch(() => ""),
    ]);
  if (!bootId.trim()) throw new Error("Could not read the host boot identifier");
  const [one, five, fifteen] = loadavg();
  if (one === undefined || five === undefined || fifteen === undefined) throw new Error("Missing host load averages");
  return {
    name,
    identity: {
      platform: system,
      architecture: arch(),
      hardwareModel: [model.replaceAll("\0", "").trim(), processors[0]?.model].filter(Boolean).join(" / ") || "unknown",
      cores: processors.length,
      id: hash(bootId.trim().toLowerCase()),
    },
    backends: available ? [backend] : [],
    load: { loadAverage: [one, five, fifteen] },
  };
}

export function browserBenchmark(version: string | undefined, unavailable?: string): Benchmark<typeof backend, string> {
  return {
    mode: "browser",
    scope: `Headless Chromium${version ? ` ${version}` : ""} on one local host, serving browser assets over loopback. Each job starts a fresh one-vCPU Wasm Linux guest with 128 MiB requested RAM.`,
    method: [
      "Reuse one browser and tab. Browser startup and initial navigation happen before the timed phase.",
      "Wall time covers filling and submitting the command, fetching and hashing the selected kernel, boot, execution, teardown, and reading back the rendered result. Browser asset, Federation and compilation caches can be warm.",
      "The receipt contains the SHA-256 of the uncompressed kernel bytes passed to the guest. Check the workload's full stdout against the known SHA-256 of 32 MiB of zero bytes.",
      `hash-32-mib uses /bin/sh -ec\n${script}`,
    ],
    arms: [backend],
    doesNotShow: [
      "Performance of any other browser, native backend, machine, or guest configuration.",
      "Browser startup time or an isolated measurement of guest boot or execution.",
      "Multi-host, hardware network, storage, or application performance.",
    ],
    async prepare(_, [provider]) { return provider.name; },
    unavailable: () => unavailable,
    async run(arm, provider, measure) {
      await measure({ work: "hash-32-mib", job: {
        provider, backend: arm, command: "/bin/sh", args: ["-ec", script], cpus: cpusRequested, memoryMiB,
      } });
    },
  };
}

export function browserAdapter(provider: Provider, page?: Page): Fabric {
  return {
    async listProviders() { return [provider]; },
    async runJob(job) {
      const [flag, work] = job.args ?? [];
      if (!page || job.provider !== name || job.backend !== backend || job.command !== "/bin/sh" ||
          job.args?.length !== 2 || flag !== "-ec" || work !== script ||
          job.cpus !== cpusRequested || job.memoryMiB !== memoryMiB) {
        throw new Error("The browser benchmark requires its fixed Linux guest workload");
      }
      const status = page.getByRole("status");
      const state = await status.getAttribute("data-state");
      if (state !== "idle" && state !== "finished" && state !== "failed") {
        throw new Error((await status.textContent()) || "The browser guest command is unavailable");
      }
      await page.getByRole("textbox", { name: "Linux shell command" }).fill(work);
      await page.getByRole("button", { name: "Run command" }).click();
      const completed = page.locator('#guest-command [data-state="finished"], #guest-command [data-state="failed"]');
      await completed.waitFor({ timeout: 95_000 });
      if (await completed.getAttribute("data-state") === "failed") {
        throw new Error((await completed.textContent()) || "The browser guest failed");
      }
      const read = async (key: string) => (await page.locator(`pre[aria-labelledby="guest-${key}"]`).textContent()) ?? "";
      const raw: unknown = JSON.parse(await read("receipt"));
      if (!raw || typeof raw !== "object" || !("backend" in raw) || raw.backend !== backend ||
          !("imageSha256" in raw) || !isSha256(raw.imageSha256) ||
          !("exitCode" in raw) || (raw.exitCode !== null && (typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode))) ||
          !("requestedCpus" in raw) || raw.requestedCpus !== cpusRequested ||
          !("requestedMemoryMiB" in raw) || raw.requestedMemoryMiB !== memoryMiB) {
        throw new Error("The browser returned an invalid guest receipt");
      }
      const [stdout, stderr] = await Promise.all([read("stdout"), read("stderr")]);
      if (raw.exitCode === 0 && stdout !== `${digest}\n`) throw new Error("The browser workload did not produce the expected digest");
      return { backend, imageSha256: raw.imageSha256, exitCode: raw.exitCode, stdout, stderr };
    },
  };
}

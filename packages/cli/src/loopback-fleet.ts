import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { mainModule as bin } from "./build-dir.ts";
import { stagingDirectory } from "./staging.ts";

const execute = promisify(execFile);
const seed = "fleet-1";

export async function startLoopbackFleet(signal: AbortSignal, providerArgs: string[] = []) {
  const directory = await mkdtemp(join(await stagingDirectory(fabricHome(), "loopback"), "fleet-"));
  const home = (name: string) => join(directory, name);
  const env = (name: string) => ({ ...process.env, FABRIC_HOME: home(name) });
  const children = new Map<string, { stop(): Promise<void> }>();
  const launch = async (name: string, args: string[]) => {
    signal.throwIfAborted();
    const child = spawn(process.execPath, [bin, ...args, ...providerArgs, "--name", name, "--listen", "127.0.0.1:0", "--no-announce"], {
      stdio: ["ignore", "pipe", "pipe"], env: env(name),
    });
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let stderr = "", stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-8192);
      if (/^Fabric .* at https:\/\/127\.0\.0\.1:\d+\r?\n/m.test(stdout)) ready.resolve();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    child.once("error", error => ready.reject(error));
    child.once("close", (code, reason) => {
      ready.reject(new Error(`${name} stopped during startup (${reason ?? code}). ${stderr.trim()}`));
      closed.resolve();
    });
    children.set(name, {
      async stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const escalation = setTimeout(() => child.kill("SIGKILL"), 5_000);
        try { await closed.promise; }
        finally { clearTimeout(escalation); }
      },
    });
    const abort = () => ready.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const deadline = setTimeout(() => ready.reject(new Error(`${name} was not ready after 20s. ${stderr.trim()}`)), 20_000);
    try { await ready.promise; }
    finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(deadline);
    }
  };
  const close = async () => {
    const members = [...children].filter(([name]) => name !== seed);
    await Promise.all(members.map(([, child]) => child.stop()));
    await children.get(seed)?.stop();
    await rm(directory, { recursive: true, force: true });
  };
  try { await launch(seed, ["up", "--fabric-name", "loopback"]); }
  catch (error) { await close(); throw error; }
  return {
    directory,
    home: home(seed),
    run(args: string[], caller = seed) {
      if (!children.has(caller)) throw new Error("Unknown loopback caller " + caller);
      return execute(process.execPath, [bin, ...args], { env: env(caller), signal, maxBuffer: 32 * 1024 * 1024 });
    },
    async join(name: string, options: readonly string[] = []) {
      if (!/^fleet-(?:[2-9]|[1-9]\d+)$/.test(name) || children.has(name)) throw new Error(`Invalid or duplicate loopback provider ${name}`);
      const path = join(directory, `${name}.invite`);
      try {
        await execute(process.execPath, [bin, "invite", "--out", path], { env: env(seed), signal });
        await launch(name, ["join", "--invite-file", path, ...options]);
      } finally { await rm(path, { force: true }); }
    },
    /** Stop one provider and the guests it runs. */
    async stop(name: string) {
      const child = children.get(name);
      if (!child || name === seed) throw new Error("Unknown loopback provider " + name);
      children.delete(name);
      await child.stop();
    },
    [Symbol.asyncDispose]: close,
  };
}

import { spawn, execFile } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { membershipProviderId } from "@fabric/contract/membership";
import { mainModule as main } from "./build-dir.ts";

const execute = promisify(execFile);
type Claims = Readonly<Record<string, string>>;

export function localMembership(root: string, signal?: AbortSignal) {
  const providers = new Map<string, { child: ChildProcess; closed: Promise<unknown> }>();
  const home = (name: string) => join(root, `member-${name}`);
  const env = (name: string) => ({ ...process.env, FABRIC_HOME: home(name) });
  const call = (name: string, ...args: string[]) => execute(process.execPath, [main, ...args], { env: env(name), signal });
  const shell = (name: string, args: string[] = [], options: SpawnOptions = {}) =>
    spawn(process.execPath, [main, "shell", ...args], { stdio: "pipe", ...options, env: env(name) });

  async function start(name: string, args: string[], claims: Claims) {
    const mounts = Object.entries(claims).flatMap(([workspace, directory]) => ["--workspace", `${workspace}=${directory}`]);
    const child = spawn(process.execPath, [main, ...args, "--name", name, "--listen", "127.0.0.1:0", "--no-announce", ...mounts], {
      env: env(name), stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    void closed.catch(() => {});
    providers.set(name, { child, closed });
    let diagnostic = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4000); });
    const lines = createInterface({ input: child.stdout });
    const ready = new AbortController();
    try {
      const [line] = await Promise.race([
        once(lines, "line", { signal: signal ? AbortSignal.any([ready.signal, signal]) : ready.signal }) as Promise<[string]>,
        closed.then(() => { throw new Error(`Provider ${name} stopped during startup. ${diagnostic.trim()}`); }),
      ]);
      const match = / (SHA256:[a-f0-9]{64}) at https:\/\/127\.0\.0\.1:\d+$/.exec(line);
      if (!match) throw new Error(`Unexpected provider startup output: ${line}`);
      return membershipProviderId(match[1]);
    } finally {
      ready.abort();
      lines.close();
      child.stdout.resume();
    }
  }

  async function joinMember(seed: string, name: string, claims: Claims) {
    const invite = join(root, `${name}.invite`);
    try {
      await call(seed, "invite", "--out", invite);
      return await start(name, ["join", "--invite-file", invite], claims);
    } finally {
      await rm(invite, { force: true });
    }
  }

  async function close() {
    await Promise.all([...providers.values()].map(async ({ child, closed }) => {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      try { await closed.catch(() => {}); }
      finally { clearTimeout(timeout); }
    }));
    providers.clear();
  }

  return { home, call, shell, up: (name: string, claims: Claims) => start(name, ["up"], claims), join: joinMember,
    pid: (name: string) => providers.get(name)?.child.pid, close };
}

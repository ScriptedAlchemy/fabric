import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolve as resolveWorkspacePath } from "node:path/posix";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { connect } from "../federation/fabric/client.mjs";
import { createWorkspaceServer } from "../federation/fabric/workspace-provider.mjs";
import { openWorkspace } from "../federation/fabric/workspace-session.mjs";

const [mode, configPath] = process.argv.slice(2);
if (!configPath || !["serve", "serve-files", "shell"].includes(mode)) {
  throw new Error("Usage: node scripts/fabric-workspace.mjs <serve|serve-files|shell> config.json");
}
const config = JSON.parse(readFileSync(configPath, "utf8"));
const read = (path) => readFileSync(resolve(dirname(configPath), path));
const token = (path) => read(path).toString().trim();

if (mode !== "shell") {
  const { bind = "127.0.0.1", port = 0, tls, tokenFile, ...options } = config;
  if (!tls && !["127.0.0.1", "::1"].includes(bind)) throw new Error("Listening beyond loopback requires TLS");
  const credentials = {
    ...options, token: token(tokenFile),
    tls: tls && { key: read(tls.key), cert: read(tls.cert) },
  };
  let server, ready;
  if (mode === "serve-files") {
    if (typeof options.root !== "string" || !options.root) throw new TypeError("Configure a filesystem root");
    const root = resolve(dirname(configPath), options.root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const { createFilesystemServer } = await import("../federation/fabric/filesystem-provider.mjs");
    server = await createFilesystemServer({ ...credentials, root });
    ready = { type: "filesystem-ready", root };
  } else {
    server = await createWorkspaceServer(credentials);
    ready = { type: "workspace-ready", host: options.name };
  }
  server.listen(port, bind);
  await once(server, "listening");
  console.log(JSON.stringify({ ...ready, ...server.address() }));
  const stop = () => {
    server.cancelJobs?.();
    server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} else {
  let open = openWorkspace;
  if (config.manifest) {
    const { loadNodeRemote } = await import("../federation/node.mjs");
    const manifest = URL.canParse(config.manifest) ? config.manifest : pathToFileURL(resolve(dirname(configPath), config.manifest)).href;
    ({ openWorkspace: open } = await loadNodeRemote(manifest, "workspace"));
  }
  const session = await open(config.providers.map(({ url, tokenFile }) => connect(url, { token: token(tokenFile) })));
  await shell(session, config.cwd ?? "/workspace", config.jobCpus);
}

function background(line) {
  if (!line.endsWith("&") || /[&|<>]&$/.test(line)) return false;
  let quote, escaped = false;
  for (let i = 0; i < line.length - 1; i++) {
    const char = line[i];
    if (escaped) escaped = false;
    else if (char === "\\" && quote !== "'") escaped = true;
    else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "#" && (i === 0 || /\s/.test(line[i - 1]))) return false;
  }
  return !quote && !escaped;
}

async function shell(session, cwd, cpus) {
  if (cpus !== undefined && (!Number.isSafeInteger(cpus) || cpus < 1)) throw new Error("jobCpus must be a positive integer");
  const root = "/workspace";
  const roots = new Set([root, ...session.workspaces.map(name => `${root}/${name}`)]);
  const writable = { stdout: process.stdout, stderr: process.stderr };
  const jobs = new Map();
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  let foreground, id = 0, status = 0;
  const interrupt = () => foreground?.abort();
  rl.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);

  async function run(args, controller, path = cwd) {
    try {
      const result = await session.run("/bin/sh", args, { cwd: path, cpus, signal: controller.signal,
        onEvent(event) { if (event.type === "output") writable[event.stream]?.write(event.data); },
      });
      return result.exitCode;
    } catch (error) {
      if (controller.signal.aborted) return 130;
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
  }

  function prompt() {
    if (rl.terminal) {
      rl.setPrompt(`${cwd}$ `);
      rl.prompt();
    }
  }

  async function line(input) {
    const command = input.trim();
    if (!command || command.startsWith("#")) return status;
    if (command === "pwd") { console.log(cwd); return 0; }
    if (command === "workspaces") { console.log(session.workspaces.join("\n")); return 0; }
    const cd = /^cd(?:\s+(?:"([^"]*)"|'([^']*)'|([^\s'";|&$<>`]+)))?$/.exec(command);
    if (cd) {
      const next = resolveWorkspacePath(cwd, cd[1] ?? cd[2] ?? cd[3] ?? root);
      if (roots.has(next)) { cwd = next; return 0; }
      foreground = new AbortController();
      const result = await run(["-c", ":"], foreground, next);
      if (result === 0) cwd = next;
      return result;
    }
    if (command === "jobs") {
      for (const job of jobs.values()) console.log(`[${job.id}] ${job.code ?? "running"} ${job.cwd} ${job.command}`);
      return 0;
    }
    const control = /^(wait|kill)(?:\s+%(\d+))?$/.exec(command);
    if (control) {
      const chosen = control[2] ? [jobs.get(Number(control[2]))].filter(Boolean) : [...jobs.values()];
      if (control[2] && !chosen.length) { process.stderr.write("Unknown job\n"); return 1; }
      if (control[1] === "kill") {
        if (!control[2]) { process.stderr.write("Use kill %JOB\n"); return 1; }
        chosen[0].controller.abort();
        return 0;
      }
      const results = await Promise.all(chosen.map(job => job.result));
      chosen.forEach(job => jobs.delete(job.id));
      return results.find(code => code !== 0) ?? 0;
    }

    const controller = new AbortController();
    if (!background(command)) {
      foreground = controller;
      return run(["-c", command], controller);
    }
    const job = { id: ++id, cwd, controller, command: command.slice(0, -1).trim() };
    job.result = run(["-c", job.command], controller).then(code => job.code = code);
    jobs.set(job.id, job);
    if (rl.terminal) console.log(`[${job.id}]`);
    return 0;
  }

  try {
    prompt();
    for await (const input of rl) {
      if (input.trim() === "exit") {
        process.exitCode = status;
        return;
      }
      status = await line(input);
      foreground = undefined;
      prompt();
    }
    const remaining = await Promise.all([...jobs.values()].map(job => job.result));
    process.exitCode = status || remaining.find(code => code !== 0) || 0;
  } finally {
    for (const job of jobs.values()) job.controller.abort();
    process.removeListener("SIGINT", interrupt);
    rl.close();
  }
}

import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { spanFrameParts } from "@fabric/contract/span";
import { decodeJsonText, guestArchitecture, parseProviderId } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { startSpan, type SpanReport, type SpanSubmit } from "@fabric/client/span";
import { runOnSpan, type SpanRunOptions } from "@fabric/client/span-run";
import { fabricHome } from "@fabric/provider/provider-identity";
import type { OpenSpan, OpenSpanOptions } from "./span-open.ts";
import { stagingDirectory } from "./staging.ts";
import { UsageError } from "./usage.ts";

const startupMs = 300_000;
const stopGraceMs = 15_000;
const workspacePath = "/workspace";
const applicationPath = "/run/fabric-session/application";
const infrastructure = ["providers", "origin", "cpus", "memoryMiB", "resources", "backend", "image", "root", "platform"] as const;

function refuseOptions(options: OpenSpanOptions) {
  const named = infrastructure.filter(name => options[name] !== undefined);
  if (named.length) throw new TypeError(`A session with memory: "coherent" chooses its own infrastructure. Remove ${named.join(", ")}.`);
  if (options.mounts?.length) throw new TypeError('A session with memory: "coherent" cannot mount Fabric exports yet.');
  if (options.network === "direct") throw new TypeError('A session with memory: "coherent" has no direct networking yet.');
}

/** The argv the operator provisioned for this home. It speaks native/coherent/run.py's session protocol. */
async function launcherCommand(home: string) {
  const path = join(home, "coherent.json");
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (field(error, "code") !== "ENOENT") throw error;
    throw new UsageError(`No coherent-memory backend is configured in ${path}. Fabric does not substitute guests with separate memory.`);
  }
  const config = decodeJsonText(text);
  const launcher = config.ok ? field(config.value, "launcher") : undefined;
  if (!Array.isArray(launcher) || !launcher.length || !launcher.every(arg => typeof arg === "string" && arg && !arg.includes("\0"))) {
    throw new UsageError(`${path} needs a launcher: an array of command arguments.`);
  }
  return launcher as [string, ...string[]];
}

function checkReady(line: string, agent: Uint8Array) {
  const ready = decodeJsonText(line);
  const members = ready.ok ? field(ready.value, "members") : undefined;
  if (!ready.ok || !Array.isArray(members)) throw new Error("The coherent-memory launcher sent an invalid ready record.");
  if (members.length < 2) throw new Error("The coherent-memory backend did not join two hosts.");
  if (field(ready.value, "agent") !== hash("sha256", agent)) {
    throw new Error("The coherent guest carries a different fabric-span agent. Rebuild its initramfs from this Fabric build.");
  }
}

function writer(input: Writable) {
  return {
    write: (bytes: Uint8Array) => new Promise<void>((resolve, reject) => {
      if (!bytes.byteLength) return resolve();
      input.write(bytes, error => error ? reject(error) : resolve());
    }),
    end: () => new Promise<void>((resolve, reject) => {
      input.once("error", reject);
      input.end(resolve);
    }),
  };
}

const submitTo = ([command, ...args]: [string, ...string[]], agent: Uint8Array): SpanSubmit => async (_provider, member): ReturnType<SpanSubmit> => {
  const child = spawn(command, args, { stdio: "pipe" });
  // Writes report their own failures. This keeps a launcher that already exited from raising an unhandled event.
  child.stdin.on("error", () => {});
  let killing: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    killing ??= setTimeout(() => child.kill("SIGKILL"), stopGraceMs);
  };
  member.signal.addEventListener("abort", stop, { once: true });
  if (member.signal.aborted) stop();
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  const diagnostics = (async () => { for await (const bytes of child.stderr) await member.stderr(bytes); })();
  const output = (async () => {
    let pending: Buffer | undefined = Buffer.alloc(0);
    for await (const bytes of child.stdout as AsyncIterable<Buffer>) {
      if (!pending) { await member.stdout(bytes); continue; }
      pending = Buffer.concat([pending, bytes]);
      const end = pending.indexOf(10);
      if (end < 0) {
        if (pending.length > 65536) throw new Error("The coherent-memory launcher sent an invalid ready record.");
        continue;
      }
      checkReady(pending.toString("utf8", 0, end), agent);
      member.admitted();
      member.onStdin(writer(child.stdin));
      // One guest has no provider links to wait for.
      await member.stdout(Buffer.concat(spanFrameParts({ t: "links-ready" })));
      const rest = pending.subarray(end + 1);
      pending = undefined;
      if (rest.length) await member.stdout(rest);
    }
  })();
  try {
    await Promise.all([output, diagnostics]);
    const [code, signal] = await closed;
    if (code === 0) return {};
    return { error: `The coherent guest was lost: its launcher ended with ${signal ?? `exit ${code}`}`, outcome: "lost" };
  } catch (error) {
    stop();
    await closed.catch(() => {});
    throw error;
  } finally {
    clearTimeout(killing);
    member.signal.removeEventListener("abort", stop);
  }
};

/** Open one Linux guest whose processes, threads and memory span the operator's coherent hosts. */
export async function openCoherentSpan(options: OpenSpanOptions, loadAgent: NonNullable<OpenSpanOptions["agent"]>): Promise<OpenSpan> {
  refuseOptions(options);
  const home = options.home ?? fabricHome();
  const launcher = await launcherCommand(home);
  // The backend runs only on ARM64 hosts.
  const agent = await loadAgent(guestArchitecture("arm64"));
  // The guest is one member of no single provider, so its identity names the backend.
  const id = parseProviderId(`SHA256:${hash("sha256", "fabric-coherent-memory")}`);
  if (!id.ok) throw new Error(id.error.message);
  const provider = { id: id.value, name: "coherent-memory" };
  const signal = options.signal ?? new AbortController().signal;
  const { onDiagnostic } = options;
  const staging = await stagingDirectory(home, "coherent-session");
  const files = new AbortController();
  const fileSignal = AbortSignal.any([files.signal, signal]);
  const writes = new Set<Promise<unknown>>();
  let span: ReturnType<typeof startSpan>;
  try {
    span = startSpan({ providers: [provider], origin: provider.id, agent: () => new Uint8Array(), signal,
      startupMs: options.deadlineMs ?? startupMs, startupHint: "Pass a larger deadlineMs to allow longer.",
      submit: submitTo(launcher, agent), ...(onDiagnostic && { diagnostic: (from, bytes) => onDiagnostic(from, bytes.toString()) }) });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  const ended = span.ended().then(async () => {
    files.abort(new Error("Coherent session closed."));
    await Promise.allSettled(writes);
    await rm(staging, { recursive: true, force: true });
  });
  ended.catch(() => {});

  /** Copy a host directory's entries into the guest, then rename them into place there. */
  async function send(directory: string) {
    const names = await readdir(directory);
    if (!names.length) return;
    const archive = spawn("tar", ["--format", "ustar", "-czf", "-", "-C", directory, ...names.map(name => `./${name}`)],
      { stdio: ["ignore", "pipe", "pipe"], signal: fileSignal, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const packed = once(archive, "close") as Promise<[number | null]>;
    packed.catch(() => {});
    archive.stderr.resume();
    const script = 'incoming=$1/.incoming-$2; b=/.fabric/busybox; $b mkdir -p "$incoming" && $b tar -xzf - -C "$incoming" && $b mv "$incoming"/* "$1"/';
    const unpacked = await runOnSpan(span, "/.fabric/busybox", ["sh", "-c", script, "receive", applicationPath, crypto.randomUUID()],
      { stdin: archive.stdout, signal: fileSignal, cwd: "/", background: true });
    const [code] = await packed;
    if (code !== 0) throw new Error(`Could not pack the application files: tar exited ${code}.`);
    if (unpacked.exitCode !== 0) throw new Error(`The coherent guest could not unpack the application files. ${unpacked.error ?? unpacked.stderr}`);
  }

  const members = await span.ready();
  if ("error" in members) {
    await span.close().catch(() => {});
    await ended;
    throw new Error(members.error);
  }
  let report: Promise<SpanReport> | undefined;
  const close = () => report ??= span.close().finally(() => ended);
  return {
    members, close, ended: () => ended,
    run: (command, args, run) => runOnSpan(span, command, args, run),
    workspace: {
      path: workspacePath, applicationPath,
      async withApplicationFiles(write) {
        fileSignal.throwIfAborted();
        const writing = (async () => {
          const directory = await mkdtemp(join(staging, "files-"));
          try {
            const result = await write(directory, fileSignal);
            await send(directory);
            return result;
          } finally { await rm(directory, { recursive: true, force: true }); }
        })();
        writes.add(writing);
        try { return await writing; } finally { writes.delete(writing); }
      },
      runHost: (command: string, args: readonly string[], run: SpanRunOptions) => runOnSpan(span, command, args, { ...run, background: true }),
    },
    async [Symbol.asyncDispose]() { await close(); },
  };
}

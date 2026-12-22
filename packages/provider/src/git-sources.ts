import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, stat, statfs, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { field } from "@fabric/contract/wire";
import { requireDisk } from "@fabric/guest/disk-backing";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { alive, diskFloorBytes } from "@fabric/guest/work-disk";
import { removeTree } from "./export-snapshot.ts";
import { machineDirectory, privateDirectory } from "./provider-identity.ts";

/** A commit of a repository, as a submitter names it. */
export interface GitCommit {
  /** An https address without credentials. */
  readonly git: string;
  /** The commit's full object name. */
  readonly commit: string;
}

/** One job's own files at a commit. */
export interface GitCheckout {
  /** The files and a .git directory with this one commit. The job may change all of it. Never run Git here afterwards. */
  readonly directory: string;
  /** What the checkout lacks, in sentences for people. */
  readonly notes: readonly string[];
  close(): Promise<void>;
}

/** The remote does not give this machine the commit. Whoever has it can send what is missing. */
export interface MissingCommit {
  /** Commits whose files this machine has already, the last used first. */
  readonly have: readonly string[];
  readonly reason: string;
}

export class GitSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GitSourceError";
  }
}

const objectName = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** How many commits a submitter is told about, or may name as near its own. */
const maxCommits = 64;
/** How long a commit stays after its last checkout. */
export const unusedMs = 7 * 86_400_000;

/** Refuse what is not a plain https address or a full object name, before either reaches Git. */
export function checkCommit({ git, commit }: GitCommit, protocol = "https") {
  let url;
  try { url = new URL(git); } catch { throw new GitSourceError("A Git source needs an https address."); }
  // The address is not repeated in these messages, because it can hold a password.
  if (url.protocol !== `${protocol}:`) throw new GitSourceError("A machine fetches a Git source over https only.");
  if (url.username || url.password || url.search || url.hash) {
    throw new GitSourceError("The address of a Git source cannot hold credentials, a query or a fragment. Name a local clone as repository instead.");
  }
  if (!objectName.test(commit)) throw new GitSourceError("A Git source needs the commit's full object name.");
  return { git: url.href, commit };
}

/**
 * The Git objects one machine keeps for its jobs, and the checkouts it makes from them.
 *
 * What a remote gives to anybody is kept once for each address. What a submitter sent is kept apart, for that submitter
 * alone, so nobody gets a private commit by naming it. Only packs that Git has verified enter a store, each by a rename,
 * and a commit counts as present once its record exists. An interrupted fetch leaves only a directory in `checkouts`.
 * Jobs never see a store.
 */
export function gitSources(machine = machineDirectory(), {
  floorBytes = diskFloorBytes, protocol = "https",
  /** A repository's packs are joined into one past this count, because Git searches each of them for an object. */
  maxPacks = 50,
} = {}) {
  const stores = join(machine, "git"), scratch = join(machine, "checkouts");
  let opened: Promise<void> | undefined;

  async function open() {
    for (const directory of [machine, stores, scratch]) await privateDirectory(directory);
    await requireDisk(machine, "Git sources");
    for (const name of await readdir(scratch)) {
      const pid = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(name)?.[1];
      if (pid && !alive(Number(pid))) await removeTree(join(scratch, name));
    }
  }

  async function work<T>(signal: AbortSignal, run: (directory: string, signal: AbortSignal) => Promise<T>, keep = false): Promise<T> {
    await (opened ??= open().catch(error => { opened = undefined; throw error; }));
    signal.throwIfAborted();
    const directory = await mkdtemp(join(scratch, `${process.pid}-`));
    let done = false;
    try {
      await using room = await watchRoom(machine, floorBytes, signal);
      try {
        const result = await run(directory, room.signal);
        done = true;
        return result;
      } catch (error) {
        room.signal.throwIfAborted();
        throw error;
      }
    } finally { if (!done || !keep) await removeTree(directory); }
  }

  const storeOf = (git: string, commit: string, submitter = "") =>
    join(stores, createHash("sha256").update([git, commit.length, submitter].join("\0")).digest("hex"));

  /** A bare repository in scratch that reads the stores' objects and offers their commits to a remote. */
  async function borrow(directory: string, commit: string, from: readonly string[], signal: AbortSignal, bare = true) {
    const git = (args: readonly string[], input?: Readable | string) => runGit(directory, args, signal, protocol, input);
    await git(["init", "-q", "--template=", `--object-format=${commit.length === 64 ? "sha256" : "sha1"}`, ...bare ? ["--bare"] : []]);
    const base = bare ? directory : join(directory, ".git");
    await mkdir(join(base, "objects/info"), { recursive: true });
    // Git complains about a store that has nothing yet, and that would hide why it fails.
    const objects = await Promise.all(from.map(async store => await stat(join(store, "objects")).catch(absent) ? JSON.stringify(join(store, "objects")) + "\n" : ""));
    await writeFile(join(base, "objects/info/alternates"), objects.join(""));
    return { git, base };
  }

  async function commitsIn(store: string) {
    const names = await readdir(join(store, "commits")).catch(absent) ?? [];
    const used = await Promise.all(names.filter(name => objectName.test(name)).map(async name =>
      ({ name, at: (await stat(join(store, "commits", name)).catch(absent))?.mtimeMs ?? 0 })));
    return used.sort((a, b) => b.at - a.at);
  }

  /** Let Git treat each commit as if it had no parents. The stores hold no history. */
  const shallow = (base: string, commits: readonly string[]) => writeFile(join(base, "shallow"), commits.map(name => name + "\n").join(""));

  /** Move the packs of a scratch repository into a store. */
  async function movePacks(base: string, store: string) {
    const packs = join(base, "objects/pack");
    await mkdir(join(store, "objects/pack"), { recursive: true });
    // Git finds a pack by its index.
    const files = (await readdir(packs)).filter(name => /^pack-[0-9a-f]+\.(?:pack|rev|idx)$/.test(name));
    for (const name of files.sort((a, b) => Number(a.endsWith(".idx")) - Number(b.endsWith(".idx")))) {
      await rename(join(packs, name), join(store, "objects/pack", name));
    }
  }

  /** Keep a verified commit. Its record comes last. */
  async function publish(base: string, store: string, commit: string) {
    await movePacks(base, store);
    await mkdir(join(store, "commits"), { recursive: true });
    const record = join(base, "record");
    await writeFile(record, "");
    await rename(record, join(store, "commits", commit));
  }

  /** Every file of these commits is here. The hash of each object was checked when its pack arrived. */
  async function complete(git: Borrowed["git"], commits: readonly string[]) {
    // Git would follow a tag to its commit, and the job would get another commit than the one named.
    const types = await git(["cat-file", "--batch-check=%(objecttype)"], commits.join("\n") + "\n");
    if (types !== "commit\n".repeat(commits.length)) throw new GitSourceError(`${commits.length === 1 ? commits[0] : "An object"} is not a commit this machine has.`);
    await git(["rev-list", "--objects", "--quiet", "--stdin"], commits.join("\n") + "\n");
  }

  /** Whether these commits are whole. A record alone proves nothing: a submitter's store counts on objects of the shared one. */
  async function whole(git: Borrowed["git"], commits: readonly string[], stores: readonly string[], signal: AbortSignal) {
    try { await complete(git, commits); return true; }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof GitSourceError)) throw error;
      for (const store of stores) for (const name of commits) await rm(join(store, "commits", name), { force: true });
      return false;
    }
  }

  async function fetch(source: GitCommit, store: string, wanted: string, signal: AbortSignal) {
    await work(signal, async (directory, signal) => {
      const { git, base } = await borrow(directory, wanted, [store], signal);
      const known = (await commitsIn(store)).slice(0, maxCommits).map(({ name }) => name);
      await shallow(base, known);
      await writeFile(join(base, "packed-refs"), known.map(name => `${name} refs/have/${name}\n`).join(""));
      await git(["fetch", "-q", "--depth=1", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules",
        "--", source.git, wanted]);
      await complete(git, [wanted]);
      await publish(base, store, wanted);
    });
  }

  /** Join a store's packs once there are many, without the commits nobody used for a week. Skipped while the store is read. */
  async function tidy(store: string, signal: AbortSignal) {
    const packs = async () => (await readdir(join(store, "objects/pack")).catch(absent) ?? []).filter(name => name.endsWith(".idx"));
    if ((await packs()).length <= maxPacks) return;
    using alone = await tryRootBuildLock(store + ".lock", "exclusive");
    if (!alone) return;
    await work(signal, async (directory, signal) => {
      const old = await packs(), commits = (await commitsIn(store)).map(({ name, at }) => ({ name, kept: Date.now() - at < unusedMs }));
      const kept = commits.filter(commit => commit.kept).map(({ name }) => name);
      const { git, base } = await borrow(directory, commits[0]?.name ?? "", [store], signal);
      await shallow(base, kept);
      // Objects of the shared store are not here. Whoever needs one finds it missing and has it sent again.
      const joined = (await git(["pack-objects", "-q", "--revs", "--missing=allow-any", join(base, "objects/pack/pack")], kept.join("\n") + "\n")).trim();
      for (const { name, kept } of commits) if (!kept) await rm(join(store, "commits", name));
      await movePacks(base, store);
      for (const index of old) {
        if (index === `pack-${joined}.idx`) continue;
        for (const end of [".idx", ".rev", ".pack"]) await rm(join(store, "objects/pack", index.replace(/\.idx$/, end)), { force: true });
      }
    });
  }

  type Borrowed = Awaited<ReturnType<typeof borrow>>;

  /** Hold a store while its objects are read, so that nothing is removed from it. */
  const reading = (store: string, signal: AbortSignal) => lockStore(store, "read", signal);

  async function checkout(source: GitCommit, from: readonly string[], signal: AbortSignal): Promise<GitCheckout | undefined> {
    return work(signal, async (directory, signal) => {
      const { git, base } = await borrow(directory, source.commit, from, signal, false);
      await shallow(base, [source.commit]);
      if (!await whole(git, [source.commit], from, signal)) {
        await removeTree(directory);
        return;
      }
      await git(["-c", "checkout.workers=8", "checkout", "-q", "--detach", source.commit]);
      if (process.platform === "darwin" && await git(["status", "--porcelain", "-uno"])) {
        throw new GitSourceError("The commit has file names that this machine's disk cannot keep apart. Run the job on a Linux machine.");
      }
      const notes = await missingFiles(git);
      await git(["pack-objects", "-q", "--revs", join(base, "objects/pack/pack")], source.commit + "\n");
      await rm(join(base, "objects/info/alternates"));
      await git(["config", "remote.origin.url", source.git]);
      const now = new Date();
      for (const store of from) await utimes(join(store, "commits", source.commit), now, now).catch(absent);
      return { directory, notes, async close() {
        await removeTree(directory);
        // Nobody waits for this job any more.
        for (const store of from) await tidy(store, AbortSignal.timeout(10 * 60_000)).catch(error => process.emitWarning(error));
      } };
    }, true);
  }

  return {
    /**
     * Check the commit out for one job, after fetching it if this machine lacks it. When the remote does not give it, the
     * commits in `near` are fetched, and the answer says what `receive` can leave out.
     */
    async checkout(named: GitCommit, submitter: string, near: readonly string[], signal: AbortSignal): Promise<GitCheckout | MissingCommit> {
      const source = checkCommit(named, protocol), { git, commit } = source;
      if (near.length > maxCommits || !near.every(name => objectName.test(name) && name.length === commit.length)) {
        throw new GitSourceError(`Name at most ${maxCommits} commits near the wanted one, each by its full object name.`);
      }
      await privateDirectory(stores);
      const shared = storeOf(git, commit), own = storeOf(git, commit, submitter);
      using _shared = await reading(shared, signal);
      using _own = await reading(own, signal);
      const has = async (store: string, name: string) => await stat(join(store, "commits", name)).catch(absent) !== undefined;
      const present = async () => await has(shared, commit) || await has(own, commit) ? checkout(source, [shared, own], signal) : undefined;
      const found = await present();
      if (found) return found;
      let reason = "";
      {
        // Jobs that need the same repository wait for one fetch, whichever provider of this machine makes it.
        using _fetching = await lockStore(shared, "write", signal);
        for (const wanted of [commit, ...near]) {
          if (await has(shared, wanted)) { if (wanted === commit) break; continue; }
          try { await fetch(source, shared, wanted, signal); }
          catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof GitSourceError)) throw error;
            reason ||= error.message;
            // Asking again for another commit does not help when the remote refuses this machine or cannot be reached.
            if (!/not our ref|unadvertised object/.test(error.message)) break;
            continue;
          }
          if (wanted === commit) break;
        }
      }
      const fetched = await present();
      if (fetched) return fetched;
      const sent = (await commitsIn(own)).map(({ name }) => name);
      const usable = !sent.length || await work(signal, async (directory, signal) => {
        const { git, base } = await borrow(directory, commit, [shared, own], signal);
        await shallow(base, sent);
        return whole(git, sent, [own], signal);
      });
      const have = [...usable ? await commitsIn(own) : [], ...await commitsIn(shared)].sort((a, b) => b.at - a.at);
      return { have: have.slice(0, maxCommits).map(({ name }) => name), reason };
    },

    /** Take a pack with what this machine lacks of a commit, for this submitter's jobs only. */
    async receive(named: GitCommit, submitter: string, pack: Readable, signal: AbortSignal) {
      const { git: address, commit } = checkCommit(named, protocol);
      await privateDirectory(stores);
      const shared = storeOf(address, commit), own = storeOf(address, commit, submitter);
      using _shared = await reading(shared, signal);
      using _own = await reading(own, signal);
      await work(signal, async (directory, signal) => {
        const { git, base } = await borrow(directory, commit, [shared, own], signal);
        await shallow(base, [commit]);
        await git(["index-pack", "--stdin", "--strict"], pack);
        await complete(git, [commit]);
        await publish(base, own, commit);
      });
    },
  };
}

function absent(error: unknown): undefined {
  if (field(error, "code") !== "ENOENT") throw error;
}

/** The lock's file stays beside its store for good. Removing it would let two owners hold it. */
async function lockStore(store: string, mode: "read" | "write", signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const held = await tryRootBuildLock(store + ".lock", mode);
    if (held) return held;
    await delay(50, undefined, { signal });
  }
}

/** Abort the work when the disk falls below its floor. Nobody knows a commit's size before it has arrived. */
async function watchRoom(directory: string, floorBytes: number, signal: AbortSignal) {
  const full = new AbortController();
  const check = async () => {
    const { bavail, bsize } = await statfs(directory);
    if (bavail * bsize < floorBytes) full.abort(new GitSourceError(`This machine keeps ${Math.round(floorBytes / 2 ** 30)} GiB of its disk free, which leaves no room for the Git source.`));
  };
  await check();
  const timer = setInterval(() => { check().catch(error => full.abort(error)); }, 250);
  return { signal: AbortSignal.any([signal, full.signal]), async [Symbol.asyncDispose]() { clearInterval(timer); } };
}

async function missingFiles(git: (args: readonly string[]) => Promise<string>) {
  const notes = [];
  const modules = (await git(["ls-files", "-s", "-z"])).split("\0").filter(line => line.startsWith("160000 ")).map(line => line.slice(line.indexOf("\t") + 1));
  if (modules.length) notes.push(`Submodules are not fetched, so these directories are empty: ${modules.slice(0, 5).join(", ")}${modules.length > 5 ? ` and ${modules.length - 5} more` : ""}.`);
  const large = (await git(["ls-files", "-z", ":(attr:filter=lfs)"])).split("\0").filter(Boolean).length;
  if (large) notes.push(`Git LFS files are not fetched: ${large} ${large === 1 ? "file is a pointer" : "files are pointers"}.`);
  return notes;
}

/**
 * Run Git without anything of this machine's user: no configuration, credentials, hooks or prompts. A repository's own
 * files cannot name a program, because Git takes filters and hooks from configuration only.
 */
async function runGit(directory: string, args: readonly string[], signal: AbortSignal, protocol: string, input?: Readable | string) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, LC_ALL: "C", HOME: directory, XDG_CONFIG_HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: protocol, GIT_CEILING_DIRECTORIES: join(directory, ".."),
  };
  const fixed = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.logAllRefUpdates=false", "credential.helper=", "gc.auto=0",
    "fetch.unpackLimit=1", "fetch.fsckObjects=true", "http.lowSpeedLimit=1000", "http.lowSpeedTime=60"].flatMap(setting => ["-c", setting]);
  // A group of its own, because Git's helpers outlive a Git that is killed alone.
  const child = spawn("git", [...fixed, ...args], { cwd: directory, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const kill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* It has exited. */ } };
  signal.addEventListener("abort", kill, { once: true });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", text => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-4096); });
  try {
    const ended = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    const fed = pipeline(input instanceof Readable ? input : Readable.from(input === undefined ? [] : [input]), child.stdin)
      // Git closes its input when it refuses it, and says why itself.
      .catch(error => { if (!["EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes(String(field(error, "code")))) { kill(); throw error; } });
    const [code] = await Promise.all([ended, fed]);
    signal.throwIfAborted();
    if (code === 0) return stdout;
    const why = stderr.split("\n").filter(line => /^(?:fatal|error|remote):/.test(line)).at(0) ?? stderr.trim();
    throw new GitSourceError(`git ${args.find(arg => !arg.startsWith("-") && !arg.includes("="))} failed: ${why || `exit ${code}`}`);
  } catch (error) {
    if (field(error, "code") === "ENOENT" && field(error, "syscall") === "spawn git") throw new GitSourceError("This machine has no Git.", { cause: error });
    throw error;
  } finally { signal.removeEventListener("abort", kill); }
}

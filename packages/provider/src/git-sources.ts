import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { field } from "@fabric/contract/wire";
import { tryRootBuildLock } from "@fabric/guest/root-build-lock";
import { diskFloorBytes } from "@fabric/guest/work-disk";
import { removeTree } from "./export-snapshot.ts";
import { machineScratch } from "./machine-scratch.ts";
import { machineDirectory, privateDirectory } from "./provider-identity.ts";

/** A commit of a repository, as a submitter names it. */
export interface GitCommit {
  /** An https address without credentials. */
  readonly git: string;
  /** The commit's full object name. */
  readonly commit: string;
  /** Also bring the commits behind it, and the files to compare it with `base`. */
  readonly history?: boolean | { readonly base: string };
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
  /** Commits whose history this machine has. Only for a source with history. */
  readonly history: readonly string[];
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
export function checkCommit({ git, commit, history }: GitCommit, protocol = "https") {
  let url;
  try { url = new URL(git); } catch { throw new GitSourceError("A Git source needs an https address."); }
  // The address is not repeated in these messages, because it can hold a password.
  if (url.protocol !== `${protocol}:`) throw new GitSourceError("A machine fetches a Git source over https only.");
  if (url.username || url.password || url.search || url.hash) {
    throw new GitSourceError("The address of a Git source cannot hold credentials, a query or a fragment. Name a local clone as repository instead.");
  }
  if (history !== undefined && typeof history !== "boolean" && typeof history?.base !== "string") {
    throw new GitSourceError("A Git source's history is true, false or { base }.");
  }
  const base = typeof history === "object" ? history.base : undefined;
  if (!objectName.test(commit) || base !== undefined && (!objectName.test(base) || base.length !== commit.length)) {
    throw new GitSourceError("A Git source needs the commit's full object name.");
  }
  return { git: url.href, commit, past: Boolean(history), base, needed: base ? [commit, base] : [commit] };
}

/**
 * The Git objects one machine keeps for its jobs, and the checkouts it makes from them.
 *
 * What a remote gives to anybody is kept once for each address. What a submitter sent is kept apart, for that submitter
 * alone, so nobody gets a private commit by naming it. Only packs that Git has verified enter a store, each by a rename,
 * and a commit counts as present once its record exists. An interrupted fetch leaves only a directory in `checkouts`.
 * Jobs never see a store. History is kept in stores of its own, with commits and trees but no old files: a record there
 * means that the whole history behind the commit is present.
 */
export function gitSources(machine = machineDirectory(), {
  floorBytes = diskFloorBytes, protocol = "https",
  /** A repository's packs are joined into one past this count, because Git searches each of them for an object. */
  maxPacks = 50,
} = {}) {
  const stores = join(machine, "git"), scratch = join(machine, "checkouts");
  const { ready, work } = machineScratch(machine, floorBytes, "the Git source", message => new GitSourceError(message), [stores]);

  const storeOf = (git: string, commit: string, ...of: string[]) =>
    join(stores, createHash("sha256").update([git, commit.length, ...of].join("\0")).digest("hex"));
  /** The stores of files and of history: what anybody may use, then what this submitter sent. */
  function storesOf({ git, commit, past }: ReturnType<typeof checkCommit>, submitter: string) {
    const files = [storeOf(git, commit, ""), storeOf(git, commit, submitter)] as const;
    const history = [storeOf(git, commit, "", "history"), storeOf(git, commit, submitter, "history")] as const;
    return { files, history, read: past ? [...files, ...history] : files };
  }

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

  type Borrowed = Awaited<ReturnType<typeof borrow>>;

  async function commitsIn(store: string) {
    const names = await readdir(join(store, "commits")).catch(absent) ?? [];
    const used = await Promise.all(names.filter(name => objectName.test(name)).map(async name =>
      ({ name, at: (await stat(join(store, "commits", name)).catch(absent))?.mtimeMs ?? 0 })));
    return used.sort((a, b) => b.at - a.at);
  }

  /** Let Git treat each commit as if it had no parents. The stores hold no history. */
  const shallow = (base: string, commits: readonly string[]) => writeFile(join(base, "shallow"), lines(commits));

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
    const types = await git(["cat-file", "--batch-check=%(objecttype)"], lines(commits));
    if (types !== "commit\n".repeat(commits.length)) throw new GitSourceError(`${commits.length === 1 ? commits[0] : "An object"} is not a commit this machine has.`);
    await git(["rev-list", "--objects", "--quiet", "--stdin"], lines(commits.map(name => `${name}^{tree}`)));
  }

  /** Every commit and tree behind these commits is here. */
  const completeHistory = (git: Borrowed["git"], commits: readonly string[]) =>
    git(["rev-list", "--objects", "--filter=blob:none", "--quiet", "--stdin"], lines(commits));

  /** Whether these commits are whole. A record alone proves nothing: a submitter's store counts on objects of the shared one. */
  async function whole(git: Borrowed["git"], commits: readonly string[], stores: readonly string[], signal: AbortSignal, past: readonly string[] = []) {
    try {
      await complete(git, commits);
      if (past.length) await completeHistory(git, past);
      return true;
    }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof GitSourceError)) throw error;
      for (const store of stores) for (const name of commits) await rm(join(store, "commits", name), { force: true });
      return false;
    }
  }

  /** Fetch a commit and its files into a store, or with `past` its history without them. */
  async function fetch(source: GitCommit, store: string, wanted: string, signal: AbortSignal, past = false) {
    await work(signal, async (directory, signal) => {
      const { git, base } = await borrow(directory, wanted, [store], signal);
      const known = (await commitsIn(store)).slice(0, maxCommits).map(({ name }) => name);
      if (!past) await shallow(base, known);
      await writeFile(join(base, "packed-refs"), known.map(name => `${name} refs/have/${name}\n`).join(""));
      await git(["fetch", "-q", past ? "--filter=blob:none" : "--depth=1", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules",
        "--", source.git, wanted]);
      await (past ? completeHistory : complete)(git, [wanted]);
      await publish(base, store, wanted);
    });
  }

  /** Join a store's packs once there are many, without the commits nobody used for a week. Skipped while the store is read. */
  async function tidy(store: string, past: boolean, signal: AbortSignal) {
    const packs = async () => (await readdir(join(store, "objects/pack")).catch(absent) ?? []).filter(name => name.endsWith(".idx"));
    if ((await packs()).length <= maxPacks) return;
    using alone = await tryRootBuildLock(store + ".lock", "exclusive");
    if (!alone) return;
    await work(signal, async (directory, signal) => {
      const old = await packs(), commits = (await commitsIn(store)).map(({ name, at }) => ({ name, kept: Date.now() - at < unusedMs }));
      const kept = commits.filter(commit => commit.kept).map(({ name }) => name);
      const { git, base } = await borrow(directory, commits[0]?.name ?? "", [store], signal);
      if (!past) await shallow(base, kept);
      // Objects of the shared store are not here. Whoever needs one finds it missing and has it sent again.
      const joined = (await git(["pack-objects", "-q", "--revs", "--missing=allow-any", join(base, "objects/pack/pack")], lines(kept))).trim();
      for (const { name, kept } of commits) if (!kept) await rm(join(store, "commits", name));
      await movePacks(base, store);
      for (const index of old) {
        if (index === `pack-${joined}.idx`) continue;
        for (const end of [".idx", ".rev", ".pack"]) await rm(join(store, "objects/pack", index.replace(/\.idx$/, end)), { force: true });
      }
    });
  }

  /** The commit that a three-dot diff compares with, or none when the stores cannot tell. */
  async function mergeBases(git: Borrowed["git"], base: string | undefined, commit: string) {
    if (!base) return [];
    try { return (await git(["merge-base", "--all", base, commit])).split("\n").filter(Boolean).slice(0, 1); }
    catch (error) {
      if (!(error instanceof GitSourceError)) throw error;
      return [];
    }
  }

  /** The job's folder, from stores that hold all of it, or nothing when they do not. */
  async function checkout(source: ReturnType<typeof checkCommit>, stores: ReturnType<typeof storesOf>, signal: AbortSignal): Promise<GitCheckout | undefined> {
    const { commit, past, needed } = source, from = stores.read;
    return work(signal, async (directory, signal) => {
      const { git, base } = await borrow(directory, commit, from, signal, false);
      // Git treats a shallow commit as if it had no parents. With history it has to see them.
      if (!past) await shallow(base, [commit]);
      const files = [...needed, ...await mergeBases(git, source.base, commit)];
      if (!await whole(git, files, from, signal, past ? needed : [])) return;
      await git(["-c", "checkout.workers=8", "checkout", "-q", "--detach", commit]);
      if (process.platform === "darwin" && await git(["status", "--porcelain", "-uno"])) {
        throw new GitSourceError("The commit has file names that this machine's disk cannot keep apart. Run the job on a Linux machine.");
      }
      const notes = await missingFiles(git);
      const pack = join(base, "objects/pack/pack");
      if (!past) await git(["pack-objects", "-q", "--revs", pack], commit + "\n");
      else {
        const trees = await git(["rev-list", "--objects", "--stdin"], lines(files.map(name => `${name}^{tree}`)));
        await git(["pack-objects", "-q", pack], trees);
        const behind = await git(["rev-list", "--objects", "--filter=blob:none", "--stdin"], lines(needed));
        await git(["pack-objects", "-q", pack], behind);
        // Old files are absent on purpose, which Git accepts in a partial clone.
        for (const name of await readdir(dirname(pack))) if (name.endsWith(".pack")) await writeFile(join(dirname(pack), name.replace(/pack$/, "promisor")), "");
        for (const setting of [["core.repositoryformatversion", "1"], ["extensions.partialclone", "origin"],
          ["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"]]) await git(["config", ...setting]);
      }
      await rm(join(base, "objects/info/alternates"));
      await git(["config", "remote.origin.url", source.git]);
      const now = new Date();
      for (const store of from) await utimes(join(store, "commits", commit), now, now).catch(absent);
      return { directory, notes, async close() {
        await removeTree(directory);
        // Nobody waits for this job any more.
        for (const store of from) {
          await tidy(store, stores.history.includes(store), AbortSignal.timeout(10 * 60_000)).catch(error => process.emitWarning(error));
        }
      } };
    }, true);
  }

  const has = async (store: string, name: string) => await stat(join(store, "commits", name)).catch(absent) !== undefined;

  return {
    /**
     * Check the commit out for one job, after fetching it if this machine lacks it. When the remote does not give it, the
     * commits in `near` are fetched, and the answer says what `receive` can leave out.
     */
    async checkout(named: GitCommit, submitter: string, near: readonly string[], signal: AbortSignal): Promise<GitCheckout | MissingCommit> {
      const source = checkCommit(named, protocol), { commit, past, needed } = source;
      if (near.length > maxCommits || !near.every(name => objectName.test(name) && name.length === commit.length)) {
        throw new GitSourceError(`Name at most ${maxCommits} commits near the wanted one, each by its full object name.`);
      }
      await ready();
      const stores = storesOf(source, submitter), [shared, own] = stores.files, [sharedPast, ownPast] = stores.history;
      using held = new DisposableStack();
      for (const store of stores.read) held.use(await lockStore(store, "read", signal));
      const hasPast = async (name: string) => await has(sharedPast, name) || await has(ownPast, name);
      const hasFiles = async (name: string) => await has(shared, name) || await has(own, name);
      const every = async (names: readonly string[], present: (name: string) => Promise<boolean>) => (await Promise.all(names.map(present))).every(Boolean);
      // A submitter's history store holds the files it sent too, so only the checkout can tell whether they are all here.
      const present = async () => await every(needed, past ? hasPast : hasFiles) ? checkout(source, stores, signal) : undefined;
      const found = await present();
      if (found) return found;
      let reason = "";
      /** Get what is needed into a shared store, and what is near it when the remote does not have all of that. */
      const gather = async (store: string, wanted: readonly string[], here: (name: string) => Promise<boolean>, historic: boolean) => {
        // Jobs that need the same repository wait for one fetch, whichever provider of this machine makes it.
        using _fetching = await lockStore(store, "write", signal);
        for (const name of new Set([...wanted, ...near])) {
          if (!wanted.includes(name) && await every(wanted, here)) break;
          try {
            if (!await here(name)) await fetch(source, store, name, signal, historic);
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof GitSourceError)) throw error;
            reason ||= error.message;
            // Asking for another commit does not help when the remote refuses this machine or cannot be reached.
            if (!/not our ref|unadvertised object/.test(error.message)) break;
          }
        }
      };
      let files = needed;
      if (past) {
        await gather(sharedPast, needed, hasPast, true);
        if (source.base && await every(needed, hasPast)) {
          files = [...needed, ...await work(signal, async (directory, signal) => {
            const { git } = await borrow(directory, commit, stores.read, signal);
            return mergeBases(git, source.base, commit);
          })];
        }
      }
      await gather(shared, files, past ? name => has(shared, name) : hasFiles, false);
      const fetched = await present();
      if (fetched) return fetched;
      const recent = async (stores: readonly string[]) =>
        (await Promise.all(stores.map(commitsIn))).flat().sort((a, b) => b.at - a.at).slice(0, maxCommits).map(({ name }) => name);
      const sent = (await commitsIn(own)).map(({ name }) => name);
      const usable = !sent.length || await work(signal, async (directory, signal) => {
        const { git, base } = await borrow(directory, commit, [shared, own], signal);
        await shallow(base, sent);
        return whole(git, sent, [own], signal);
      });
      return { have: await recent(usable ? [own, shared] : [shared]), history: past ? await recent([ownPast, sharedPast]) : [], reason };
    },

    /** Take a pack with what this machine lacks of a commit, for this submitter's jobs only. */
    async receive(named: GitCommit, submitter: string, pack: Readable, signal: AbortSignal) {
      const source = checkCommit(named, protocol), { commit, past, needed } = source;
      await ready();
      const stores = storesOf(source, submitter);
      using held = new DisposableStack();
      for (const store of stores.read) held.use(await lockStore(store, "read", signal));
      await work(signal, async (directory, signal) => {
        const { git, base } = await borrow(directory, commit, stores.read, signal);
        if (!past) await shallow(base, [commit]);
        // With history old files are absent, so Git can check each object but not that every link leads somewhere.
        await git(["index-pack", "--stdin", past ? "--fsck-objects" : "--strict"], pack);
        if (past) await completeHistory(git, needed);
        await complete(git, [...needed, ...await mergeBases(git, source.base, commit)]);
        const store = past ? stores.history[1] : stores.files[1];
        for (const name of needed) await publish(base, store, name);
      });
    },
  };
}

const lines = (names: readonly string[]) => names.map(name => name + "\n").join("");

function absent(error: unknown): undefined {
  if (field(error, "code") !== "ENOENT") throw error;
}

/**
 * Readers keep a store's objects from being removed, and one writer fetches. The lock's file stays beside its store for
 * good, because removing it would let two owners hold it.
 */
async function lockStore(store: string, mode: "read" | "write", signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const held = await tryRootBuildLock(store + ".lock", mode);
    if (held) return held;
    await delay(50, undefined, { signal });
  }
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
    PATH: process.env.PATH, LC_ALL: "C",
    // A machine may have to trust a private certificate authority, such as a proxy's.
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO ?? process.env.SSL_CERT_FILE,
    HOME: directory, XDG_CONFIG_HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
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

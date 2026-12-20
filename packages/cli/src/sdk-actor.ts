import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { untilAbort } from "@fabric/client/abort";
import { decodeJsonText } from "@fabric/contract";
import type { JsonValue } from "@fabric/contract";
import { privateDirectory } from "@fabric/provider/provider-identity";
import { interruptedSession } from "./environment-session.ts";
import { catalogLock, entryPath, environmentName, present, readRecord, registry, requireLock } from "./environment-store.ts";
import type { CommandResult } from "./sdk-process.ts";

export type ActorValue = JsonValue;

export interface ActorDefinition {
  environment: string;
  command: readonly [string, ...string[]];
  initialState: ActorValue;
}

export interface ActorStatus {
  state: ActorValue;
  pending: { id: string; status: "running" | "unknown" } | null;
}

export class ActorOutcomeUnknown extends Error {
  readonly id: string;
  readonly jobId: string | undefined;
  constructor(name: string, id: string, jobId: string | undefined, cause: unknown) {
    super(`Actor ${name} call ${id} has an unknown outcome. Reconcile its effects and call recover().`, { cause });
    this.name = "ActorOutcomeUnknown";
    this.id = id;
    this.jobId = jobId;
  }
}

type Execute = (environment: string, command: readonly string[], input: string,
  signal: AbortSignal | undefined, onJob: (id: string) => void, ticket: string) => Promise<CommandResult>;

function decode(text: string) {
  const result = decodeJsonText(text, { maxBytes: 1 << 20, maxNodes: 1 << 20 });
  if (!result.ok) throw new TypeError(result.error.message);
  return result.value;
}

function encode(value: ActorValue) {
  const text = JSON.stringify(value, (_key, input: unknown) => {
    if (input === undefined || typeof input === "number" && !Number.isFinite(input) ||
        typeof input === "function" || typeof input === "symbol") throw new TypeError("Actors need JSON values.");
    return input;
  });
  if (Buffer.byteLength(text) > 1 << 20) throw new RangeError("Actor state, message and result are each limited to 1 MiB.");
  decode(text);
  return text;
}

async function ledger(home: string) {
  await privateDirectory(home);
  const db = new DatabaseSync(join(home, "actors.sqlite"), { timeout: 5000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS actors (
      name TEXT PRIMARY KEY, generation TEXT NOT NULL, definition TEXT NOT NULL, state TEXT NOT NULL, pending TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS actor_calls (
      name TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, owner INTEGER NOT NULL,
      status TEXT NOT NULL, reply TEXT, PRIMARY KEY(name,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS actor_dispatches (
      name TEXT PRIMARY KEY, ticket TEXT NOT NULL UNIQUE, owner INTEGER
    ) STRICT`);
  } catch (error) { db.close(); throw error; }
  return db;
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = action();
    db.exec("COMMIT");
    return value;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && "code" in error && error.code === "ESRCH"); }
}

export async function claimActorDispatch(home: string, ticket: string) {
  // An orphaned CLI must claim its ticket before it can start a guest. Recovery retires that ticket in the ledger transaction.
  using db = await ledger(home);
  if (!db.prepare("UPDATE actor_dispatches SET owner=? WHERE ticket=? AND owner IS NULL").run(process.pid, ticket).changes) {
    throw new Error("The actor no longer owns this command.");
  }
}

export async function refuseActorDispatch(home: string, ticket: string) {
  using db = await ledger(home);
  db.prepare(`UPDATE actor_calls SET status='refused' WHERE status='running' AND (name,id) IN (
    SELECT actors.name,actors.pending FROM actors JOIN actor_dispatches USING(name) WHERE ticket=? AND owner=?
  )`).run(ticket, process.pid);
}

function actorName(name: string) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(name)) throw new TypeError("An actor needs a name of 1 to 64 letters, digits, dots, dashes or underscores.");
}

export async function openActor(home: string, name: string, definition: ActorDefinition | undefined, execute: Execute, lifetime?: AbortSignal) {
  actorName(name);
  if (definition && (!Array.isArray(definition.command) || !definition.command[0] ||
    !definition.command.every(arg => typeof arg === "string" && !arg.includes("\0")))) {
    throw new TypeError("An actor needs a command and string arguments without NUL characters.");
  }
  const requested = definition && encode({ environment: environmentName(definition.environment), command: [...definition.command] });
  const initial = definition && encode(definition.initialState);
  using db = await ledger(home);
  lifetime?.throwIfAborted();
  if (requested !== undefined && initial !== undefined) db.prepare("INSERT OR IGNORE INTO actors VALUES(?,?,?,?,NULL)").run(name, randomUUID(), requested, initial);
  const entry = db.prepare("SELECT generation,definition FROM actors WHERE name=?").get(name);
  if (!entry) throw new Error(`No actor named ${name}.`);
  if (requested !== undefined && requested !== entry.definition) throw new Error("This actor already has a different environment or command.");
  const stored = decode(String(entry.definition));
  if (!stored || typeof stored !== "object" || !("environment" in stored) || typeof stored.environment !== "string" ||
    !("command" in stored) || !Array.isArray(stored.command) || !stored.command.length || !stored.command.every(arg => typeof arg === "string")) {
    throw new Error("Invalid stored actor definition.");
  }
  const { environment, command } = stored;
  const generation = String(entry.generation);
  function read(db: DatabaseSync) {
    const row = db.prepare("SELECT state,pending FROM actors WHERE name=? AND generation=?").get(name, generation);
    if (!row) throw new Error("Actor removed or replaced.");
    return row;
  }
  function commit(db: DatabaseSync, id: string, state: string, reply: string) {
    if (!db.prepare("UPDATE actors SET state=?,pending=NULL WHERE name=? AND pending=?").run(state, name, id).changes) {
      throw new Error("The actor no longer owns this call.");
    }
    db.prepare("UPDATE actor_calls SET status='done',reply=? WHERE name=? AND id=?").run(reply, name, id);
    db.prepare("DELETE FROM actor_dispatches WHERE name=?").run(name);
  }
  async function invoke(id: string, message: string, signal?: AbortSignal): Promise<ActorValue> {
    signal?.throwIfAborted();
    const digest = createHash("sha256").update(message).digest("hex");
    using db = await ledger(home);
    signal?.throwIfAborted();
    const ticket = randomUUID();
    const prepared = transaction(db, () => {
      const { state, pending } = read(db);
      const call = db.prepare("SELECT digest,status,reply FROM actor_calls WHERE name=? AND id=?").get(name, id);
      if (call && call.digest !== digest) throw new Error("That call ID already refers to another message.");
      if (call?.status === "done") return { reply: String(call.reply) };
      if (pending !== null) throw new Error(`Actor has an unresolved call ${pending}. Inspect its status before continuing.`);
      db.prepare("INSERT INTO actor_calls VALUES(?,?,?,?,'running',NULL)").run(name, id, digest, process.pid);
      db.prepare("INSERT INTO actor_dispatches VALUES(?,?,NULL)").run(name, ticket);
      db.prepare("UPDATE actors SET pending=? WHERE name=?").run(id, name);
      return { state: String(state) };
    });
    if (prepared.reply !== undefined) return decode(prepared.reply);
    let jobId: string | undefined;
    let result: CommandResult | undefined;
    try {
      const input = `{"id":${JSON.stringify(id)},"state":${prepared.state},"message":${message}}\n`;
      result = await execute(environment, command, input, signal, id => { jobId = id; }, ticket);
      if (result.exitCode !== 0 || result.clipped.stdout) throw new Error(result.stderr.toString() || result.diagnostics || "The actor worker returned an incomplete response.");
      const response = decode(new TextDecoder("utf8", { fatal: true }).decode(result.stdout));
      if (!response || typeof response !== "object" || !("state" in response) || response.state === undefined || !("reply" in response) || response.reply === undefined) {
        throw new Error("The actor worker must return a JSON object with state and reply.");
      }
      const state = encode(response.state), reply = encode(response.reply);
      transaction(db, () => commit(db, id, state, reply));
      return response.reply;
    } catch (error) {
      const refused = transaction(db, () => {
        if (!db.prepare("SELECT 1 FROM actor_dispatches WHERE name=? AND ticket=?").get(name, ticket)) return false;
        if (db.prepare("DELETE FROM actor_calls WHERE name=? AND id=? AND status='refused'").run(name, id).changes) {
          if (!db.prepare("UPDATE actors SET pending=NULL WHERE name=? AND generation=? AND pending=?").run(name, generation, id).changes) {
            throw new Error("The actor no longer owns this call.");
          }
          db.prepare("DELETE FROM actor_dispatches WHERE ticket=?").run(ticket);
          return true;
        }
        const ended = result?.settled?.exitCode !== undefined;
        db.prepare("UPDATE actor_calls SET status=? WHERE name=? AND id=? AND status='running'").run(ended ? "ended" : "unknown", name, id);
        return false;
      });
      if (refused) throw error;
      throw new ActorOutcomeUnknown(name, id, jobId, error);
    }
  }
  let tail = Promise.resolve();
  return {
    name,
    async call(message: ActorValue, options: { id?: string; signal?: AbortSignal } = {}) {
      const input = encode(message), id = options.id ?? randomUUID(), signal = options.signal;
      if (typeof id !== "string" || !id.length || id.length > 128 || id.includes("\0") || !id.isWellFormed()) {
        throw new TypeError("A call ID needs 1 to 128 characters without NUL.");
      }
      // A cancelled waiter returns immediately. Its successor still waits for the preceding worker.
      const previous = tail;
      const result = untilAbort(() => previous, signal).then(() => invoke(id, input, signal));
      tail = Promise.allSettled([previous, result]).then(() => {});
      return result;
    },
    async status(): Promise<ActorStatus> {
      using db = await ledger(home);
      return transaction(db, () => {
        const row = read(db);
        const state = decode(String(row.state));
        if (row.pending === null) return { state, pending: null };
        const id = String(row.pending);
        const call = db.prepare("SELECT status,owner FROM actor_calls WHERE name=? AND id=?").get(name, id)!;
        return { state, pending: { id, status: call.status === "running" && alive(Number(call.owner)) ? "running" : "unknown" } };
      });
    },
    async recover(id: string, state: ActorValue, reply: ActorValue) {
      const committedState = encode(state), committedReply = encode(reply);
      using db = await ledger(home);
      const signal = lifetime ?? new AbortController().signal;
      function checkCall() {
        if (read(db).pending !== id) throw new Error("This is not the pending call.");
        const call = db.prepare("SELECT status,owner FROM actor_calls WHERE name=? AND id=?").get(name, id)!;
        const dispatch = db.prepare("SELECT owner FROM actor_dispatches WHERE name=?").get(name);
        if (call.status === "running" && alive(Number(call.owner)) || dispatch?.owner != null && alive(Number(dispatch.owner))) {
          throw new Error("The call is still running.");
        }
        return call.status;
      }
      signal.throwIfAborted();
      if (transaction(db, () => {
        if (checkCall() !== "ended") return false;
        commit(db, id, committedState, committedReply);
        return true;
      })) return;
      const directory = await registry(home);
      using catalog = await catalogLock(directory, signal);
      const path = entryPath(directory, environment);
      const record = (await present(path)) && await readRecord(path);
      const stopFirst = `Stop the environment with fabric env stop ${environment} before recovering this call.`;
      // Keep the catalog, operation and runtime locks through commit. A concurrent start cannot invalidate the stopped check.
      using operation = record ? requireLock(join(path, "operation.sqlite"), `An operation is in progress for ${environment}.`) : undefined;
      using stopped = record ? requireLock(join(path, "runtime.sqlite"), stopFirst) : undefined;
      if (record && await interruptedSession(path, record)) throw new Error(stopFirst);
      signal.throwIfAborted();
      transaction(db, () => {
        checkCall();
        commit(db, id, committedState, committedReply);
      });
    },
    async remove() {
      using db = await ledger(home);
      lifetime?.throwIfAborted();
      transaction(db, () => {
        if (read(db).pending !== null) throw new Error("Reconcile the pending call before removing the actor.");
        db.prepare("DELETE FROM actor_calls WHERE name=?").run(name);
        db.prepare("DELETE FROM actors WHERE name=?").run(name);
      });
    },
  };
}

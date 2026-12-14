import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

const [role, dir, ...rest] = process.argv.slice(2);
const database = `${dir}/wal.db`;
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const report = fields => console.log(JSON.stringify({ role, pid: process.pid, boot, ...fields }));
const ids = db => db.prepare("SELECT id FROM t ORDER BY id").all().map(row => row.id);
const failure = error => ({ errcode: error?.errcode ?? null, message: String(error?.message ?? error) });
const exists = async path => { while (!existsSync(path)) await sleep(25); };

if (role === "init") {
  const db = new DatabaseSync(database);
  const journalMode = db.prepare("PRAGMA journal_mode=WAL").get().journal_mode;
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  db.prepare("INSERT INTO t(id, payload) VALUES(0, ?)").run("seed");
  const seen = ids(db);
  db.close();
  report({ journalMode, seen });
} else if (role === "writer") {
  const [from, to] = rest.slice(0, 2).map(Number);
  const go = rest[2];
  const log = openSync(`${dir}/acks.log`, "a");
  const acked = [];
  let error = null, db;
  try {
    db = new DatabaseSync(database);
    const insert = db.prepare("INSERT INTO t(id, payload) VALUES(?, ?)");
    for (let id = from; id <= to; id++) {
      if (go && id === from + Math.floor((to - from + 1) / 2)) {
        writeFileSync(`${dir}/writer.paused`, String(acked.length));
        await exists(`${dir}/${go}`);
      }
      db.exec("BEGIN IMMEDIATE");
      insert.run(id, `row-${id}`);
      db.exec("COMMIT");
      writeSync(log, `${id}\n`);
      fsyncSync(log);
      acked.push(id);
    }
  } catch (caught) {
    error = failure(caught);
  }
  if (go && !existsSync(`${dir}/writer.paused`)) writeFileSync(`${dir}/writer.paused`, String(acked.length));
  let closeError = null;
  try { db?.close(); } catch (caught) { closeError = failure(caught); }
  closeSync(log);
  report({ from, to, acked, error, closeError });
} else if (role === "holder") {
  let first = null, held = null, error = null, closeError = null, db;
  try {
    db = new DatabaseSync(database);
    db.exec("BEGIN");
    first = ids(db);
  } catch (caught) {
    error = failure(caught);
  }
  writeFileSync(`${dir}/holder.ready`, error ? "refused" : "reading");
  await exists(`${dir}/holder.release`);
  if (!error) {
    try {
      held = ids(db);
      db.exec("COMMIT");
    } catch (caught) { error = failure(caught); }
  }
  try { db?.close(); } catch (caught) { closeError = failure(caught); }
  report({ first, held, error, closeError });
} else if (role === "read") {
  let seen = null, integrity = null, journalMode = null, error = null;
  try {
    const db = new DatabaseSync(database);
    seen = ids(db);
    integrity = db.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check);
    journalMode = db.prepare("PRAGMA journal_mode").get().journal_mode;
    db.close();
  } catch (caught) { error = failure(caught); }
  report({ seen, integrity, journalMode, error });
} else {
  console.error(`unknown role ${role}`);
  process.exit(64);
}

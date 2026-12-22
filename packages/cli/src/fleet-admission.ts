import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { FleetAdmission, FleetFit } from "@fabric/client/provider-pool";
import { privateDirectory } from "@fabric/provider/provider-identity";
import { processStart } from "@fabric/guest/process-start";
import { isSqliteBusy, ownerGone } from "./jobs.ts";

/**
 * How long a waiting job holds others back without renewing. A job renews after it has asked every provider for its
 * offer, which takes over ten seconds on a busy host. A later renewal still finds its ticket.
 */
const waitingLeaseMs = 15_000;

export async function fleetAdmission(home: string, project: string): Promise<FleetAdmission & AsyncDisposable> {
  await privateDirectory(home);
  const projectId = createHash("sha256").update(await realpath(project)).digest("hex");
  const id = randomUUID();
  const owner = processStart(process.pid) ?? null;
  const db = new DatabaseSync(join(home, "fleet-admission.sqlite"));
  let initialized = false;
  let active = false;

  function transaction<T>(write: () => T): T | undefined {
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
    }
  }

  async function remove(target?: string) {
    if (!initialized) return;
    const until = performance.now() + waitingLeaseMs;
    for (;;) {
      const removed = transaction(() => {
        if (target) {
          db.prepare(`INSERT INTO served (target, project, turn)
            SELECT ?, ?, coalesce(max(turn), 0) + 1 FROM served WHERE true
            ON CONFLICT (target, project) DO UPDATE SET turn = excluded.turn`).run(target, projectId);
        }
        db.prepare("DELETE FROM waiting WHERE id = ?").run(id);
        return true;
      });
      if (removed || performance.now() >= until) return;
      await delay(25);
    }
  }

  return {
    select(job, targets, fits, place, remaining) {
      if (active || remaining() <= 0) return;
      try {
        if (!initialized) {
          db.exec(`CREATE TABLE IF NOT EXISTS waiting (
            ticket INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, project TEXT NOT NULL,
            pid INTEGER NOT NULL, owner TEXT, fit TEXT NOT NULL, targets TEXT NOT NULL,
            expires INTEGER NOT NULL, claimed TEXT
          ) STRICT;
          CREATE TABLE IF NOT EXISTS served (
            target TEXT NOT NULL, project TEXT NOT NULL, turn INTEGER NOT NULL,
            PRIMARY KEY (target, project)
          ) STRICT`);
          initialized = true;
        }
        const abandoned = db.prepare("SELECT id, pid, owner FROM waiting WHERE claimed IS NOT NULL").all()
          .filter(row => ownerGone(Number(row.pid), typeof row.owner === "string" ? row.owner : undefined));
        // A late row holds nobody back, so a reused process ID does no harm here and needs no costly start time.
        const late = db.prepare("SELECT id, pid FROM waiting WHERE claimed IS NULL AND expires <= ?").all(Date.now())
          .filter(row => ownerGone(Number(row.pid)));
        const placement = transaction(() => {
          const now = Date.now();
          const left = Math.ceil(remaining());
          if (left <= 0) return;
          db.prepare("DELETE FROM waiting WHERE claimed IS NOT NULL AND expires <= ?").run(now);
          const deleteWaiting = db.prepare("DELETE FROM waiting WHERE id = ?");
          for (const row of [...abandoned, ...late]) deleteWaiting.run(String(row.id));
          db.prepare(`INSERT INTO waiting (id, project, pid, owner, fit, targets, expires) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET targets = excluded.targets, expires = excluded.expires`)
            .run(id, projectId, process.pid, owner, JSON.stringify(job), JSON.stringify(targets), now + Math.min(left, waitingLeaseMs));
          const contenders = db.prepare(`SELECT waiting.id, fit FROM waiting
            LEFT JOIN served ON served.project = waiting.project AND served.target = ?
            WHERE claimed IS NULL AND expires > ? AND ? IN (SELECT value FROM json_each(waiting.targets))
            ORDER BY coalesce(served.turn, 0), ticket`);
          const claimed = db.prepare("SELECT fit FROM waiting WHERE claimed = ?");
          const blocked = new Set<(typeof targets)[number]>();
          for (let candidate = place(blocked); candidate; candidate = place(blocked)) {
            const target = candidate.view.capabilities.id;
            if (!claimed.all(target).some(row => fits(target, JSON.parse(String(row.fit))))) {
              for (const row of contenders.iterate(target, now, target)) {
                if (row.id === id) {
                  if (remaining() <= 0) return;
                  db.prepare("UPDATE waiting SET claimed = ?, expires = ? WHERE id = ?")
                    .run(target, now + left + waitingLeaseMs, id);
                  return candidate;
                }
                const contender: FleetFit = JSON.parse(String(row.fit));
                if (fits(target, contender)) break;
              }
            }
            blocked.add(target);
          }
        });
        if (!placement) return;
        active = true;
        let released: Promise<void> | undefined;
        return {
          placement,
          release(admitted) {
            return released ??= remove(admitted ? placement.view.capabilities.id : undefined).finally(() => { active = false; });
          },
        };
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
      }
    },
    async [Symbol.asyncDispose]() {
      try { await remove(); }
      finally { db.close(); }
    },
  };
}

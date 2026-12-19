import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import type { Control } from "./exposes/control.ts";
import { manifestUrl } from "./build-dir.ts";
import { dashboardPage, dashboardScript, dashboardStyle } from "./dashboard-page.ts";
import { jobHighlights } from "./job-summary.ts";
import { UsageError } from "./usage.ts";

const hash = (body: string) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'";
const policy = `default-src 'none'; script-src ${hash(dashboardScript)}; style-src ${hash(dashboardStyle)}; ` +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface DashboardHome { home: string; control: Control }

/** One home keeps the single-home replies. Several homes tag each machine and job with its home's position. */
export async function serveDashboard(homes: readonly DashboardHome[]) {
  if (!homes.length) throw new TypeError("Provide at least one Fabric home.");
  const several = homes.length > 1;
  const each = <T>(read: (control: Control) => Promise<T>) => Promise.all(homes.map(({ control }) => read(control)));
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from("Bearer " + token);
  let origin = "";
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", policy);
    if (req.headers.host !== origin.slice(7)) { res.writeHead(403).end(); return; }
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(dashboardPage);
      return;
    }
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return; }
    if (req.method !== "POST" || req.headers.origin !== origin) { res.writeHead(403).end(); return; }
    res.setHeader("content-type", "application/json");
    try {
      const path = req.url ?? "";
      const id = /^\/logs\/([a-f0-9-]{36})$/.exec(path)?.[1];
      if (path === "/jobs") {
        const jobs = (await each(control => control.jobs())).flatMap((list, home) =>
          list.map(job => ({ ...job, highlights: jobHighlights(job), ...(several && { home }) })));
        if (several) jobs.sort((a, b) => b.started - a.started);
        res.end(JSON.stringify(jobs));
      } else if (path === "/machines") {
        const fleets = await each(control => control.status());
        if (!several) res.end(JSON.stringify(fleets[0]));
        else res.end(JSON.stringify({
          name: fleets.map(fleet => fleet.name).filter(Boolean).join(" + ") || null,
          machines: fleets.flatMap((fleet, home) => fleet.machines.map(machine => ({ ...machine, home }))),
          message: fleets.find(fleet => "message" in fleet && fleet.message)?.message,
          homes: fleets.map((fleet, i) => ({ home: homes[i]!.home, name: fleet.name, ...("message" in fleet && { message: fleet.message }) })),
        }));
      } else if (path === "/storage") {
        const storage = await each(control => control.storage());
        res.end(JSON.stringify(several ? storage : storage[0]));
      } else if (id) {
        let holder = homes[0]!.control;
        if (several) {
          const at = (await each(control => control.jobs())).findIndex(list => list.some(job => job.id === id));
          if (at < 0) throw new Error("No matching job.");
          holder = homes[at]!.control;
        }
        const output = await holder.logs(id);
        res.setHeader("content-type", "application/octet-stream");
        res.end(output);
      } else res.writeHead(404).end();
    } catch (error) {
      res.writeHead(502).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing dashboard address.");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    url: new URL(origin + "/#" + token),
    async [Symbol.asyncDispose]() {
      const closing = server[Symbol.asyncDispose]();
      server.closeAllConnections();
      await closing;
    },
  };
}

export async function dashboardCommand(args: string[], signal: AbortSignal) {
  const flags = parseArgs({ args, options: { home: { type: "string", multiple: true } } }).values;
  const paths = (flags.home ?? [fabricHome()]).map(path => resolve(path));
  if (flags.home?.some(path => !path) || new Set(paths).size !== paths.length) {
    throw new UsageError("Use fabric dashboard [--home DIR]... with each Fabric home once.");
  }
  const { loadNodeRemote } = await import(/* webpackIgnore: true */ "@fabric/client/node");
  const control = await loadNodeRemote<typeof import("./exposes/control.ts")>(manifestUrl(), "control");
  if (!control) throw new Error("The selected Fabric remote does not expose control. Rebuild or update Fabric.");
  signal.throwIfAborted();
  await using dashboard = await serveDashboard(paths.map(home => ({ home, control: control.openControl({ home }) })));
  console.log(dashboard.url.href);
  if (!signal.aborted) await once(signal, "abort");
  return 0;
}

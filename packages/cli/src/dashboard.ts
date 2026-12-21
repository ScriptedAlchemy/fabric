import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { errorMessage } from "@fabric/contract/wire";
import type { Control } from "./exposes/control.ts";
import { manifestUrl } from "./build-dir.ts";
import { dashboardPage, dashboardScript, dashboardStyle } from "./dashboard-page.ts";
import { jobHighlights } from "./job-summary.ts";
import { configuredFleet } from "./fleet-selection.ts";
import { machineHosts, machineStatus } from "./status.ts";

const hash = (body: string) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'";
const policy = `default-src 'none'; script-src ${hash(dashboardScript)}; style-src ${hash(dashboardStyle)}; ` +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export async function serveDashboard(control: Control) {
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
    const activityAbort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) activityAbort.abort();
    });
    const path = req.url ?? "";
    try {
      const id = /^\/logs\/([a-f0-9-]{36})$/.exec(path)?.[1];
      if (path === "/jobs") {
        const jobs = await control.jobs();
        res.end(JSON.stringify(jobs.map(job => ({ ...job, highlights: jobHighlights(job) }))));
      } else if (path === "/machines") res.end(JSON.stringify(await control.status()));
      else if (path === "/activity") res.end(JSON.stringify(await control.activity(activityAbort.signal)));
      else if (path === "/storage") res.end(JSON.stringify(await control.storage()));
      else if (id) {
        const output = await control.logs(id);
        res.setHeader("content-type", "application/octet-stream");
        res.end(output);
      } else res.writeHead(404).end();
    } catch (error) {
      if (path === "/activity") {
        res.writeHead(502).end(JSON.stringify({ error: "Peer activity is unavailable." }));
        return;
      }
      res.writeHead(502).end(JSON.stringify({ error: errorMessage(error) }));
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

export function dashboardControl(home: string, local: Control): Control {
  return {
    ...local,
    async status() {
      const fleet = await configuredFleet(home);
      if (!fleet) return local.status();
      const machines = fleet.providers.map(({ view }) => machineStatus(view)).sort((a, b) => a.name.localeCompare(b.name));
      const message = fleet.warnings.length ? "Some providers could not be discovered. Run fabric status for details." : "";
      return { name: null, machines, hosts: machineHosts(machines), message };
    },
  };
}

export async function dashboardCommand(args: string[], signal: AbortSignal) {
  parseArgs({ args, options: {} });
  const { loadNodeRemote } = await import(/* webpackIgnore: true */ "@fabric/client/node");
  const control = await loadNodeRemote<typeof import("./exposes/control.ts")>(manifestUrl(), "control");
  if (!control) throw new Error("The selected Fabric remote does not expose control. Rebuild or update Fabric.");
  signal.throwIfAborted();
  const home = fabricHome();
  await using dashboard = await serveDashboard(dashboardControl(home, control.openControl({ home })));
  console.log(dashboard.url.href);
  if (!signal.aborted) await once(signal, "abort");
  return 0;
}

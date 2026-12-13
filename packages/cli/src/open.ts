import { randomBytes, timingSafeEqual } from "node:crypto";
import { access } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { JobOutcome } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { readMembershipBody } from "@fabric/contract/membership-tls";
import { fabricHome } from "@fabric/provider/provider-identity";
import { serve } from "@fabric/provider/serve";
import { buildDir } from "./build-dir.ts";
import { describe, openFleet } from "./fleet.ts";
import { providerRows } from "./membership.ts";
import { enrolledWorkspaces } from "./shell.ts";
import { UsageError } from "./usage.ts";

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

async function readCommand(request: IncomingMessage) {
  let body: unknown;
  try { body = membershipWire.document(await readMembershipBody(request, 64 * 1024)); }
  catch { throw new ApiError(400, "Send a JSON object of at most 64 KiB."); }
  const script = body !== null && typeof body === "object" && "script" in body ? body.script : undefined;
  const cwd = body !== null && typeof body === "object" && "cwd" in body ? body.cwd : undefined;
  if (typeof script !== "string" || !script.trim()) throw new ApiError(400, "Send a non-empty script.");
  return { script, cwd: typeof cwd === "string" ? cwd : undefined };
}

function pageResult(outcome: JobOutcome | { status: "queued" }, failure: () => string) {
  if (outcome.status !== "done" && outcome.status !== "killed") return { status: outcome.status, message: failure() };
  const { status, stdout, stderr, truncated, receipt } = outcome;
  return { status, ...(outcome.status === "done" ? { exitCode: outcome.exitCode } : { signal: outcome.signal }), stdout, stderr, truncated, receipt };
}

/**
 * The page's view of this machine's fabric. It submits with this machine's
 * enrollment, as fabric run --preset fleet and fabric shell do. Each request
 * must carry the session token and come from the served origin.
 */
function fabricApi(home: string, token: string, origin: () => string) {
  const expected = Buffer.from(`Bearer ${token}`);
  return async (request: IncomingMessage, response: ServerResponse) => {
    const stop = new AbortController();
    response.once("close", () => stop.abort());
    try {
      const presented = Buffer.from(request.headers.authorization ?? "");
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        throw new ApiError(401, "Open the URL printed by fabric open: this request lacks its session token.");
      }
      if (request.headers.origin !== origin() || request.headers.host !== new URL(origin()).host) {
        throw new ApiError(403, "Only the page served by fabric open may use this API.");
      }
      if (request.method !== "POST") throw new ApiError(405, "Use POST.");
      const path = new URL(String(request.url), "http://localhost").pathname;
      if (path === "/api/providers") {
        let fabric;
        try { fabric = await enrolledWorkspaces(home); }
        catch (error) {
          reply(response, 200, { available: false, reason: error instanceof Error ? error.message : String(error) });
          return;
        }
        const { registry, enrollment, session } = fabric;
        const workspaces = [...registry.owners().keys()].sort().map(name => {
          const path = `/workspace/${name}`;
          try { return { path, owner: session.owner(path).name }; }
          catch (error) { return { path, why: error instanceof Error ? error.message : String(error) }; }
        });
        reply(response, 200, { available: true, fabricName: enrollment.fabricName, providers: providerRows(registry), workspaces });
      } else if (path === "/api/fleet") {
        const { script } = await readCommand(request);
        await using fleet = await openFleet({ home, signal: stop.signal, roots: false });
        const job = await fleet.schedule({ command: ["/bin/sh", "-ec", script], size: {} }, { signal: stop.signal });
        const refusals = job.refusals.map(refusal => `${refusal.name} (${refusal.state}): ${refusal.why}`);
        reply(response, 200, pageResult(job.outcome, () => [describe(job), ...refusals].join("\n")));
      } else if (path === "/api/workspace") {
        const { script, cwd } = await readCommand(request);
        if (!cwd) throw new ApiError(400, "Send the workspace directory as cwd.");
        const { session } = await enrolledWorkspaces(home);
        const outcome = await session.run(cwd, "/bin/sh", ["-ec", script], { signal: stop.signal });
        reply(response, 200, pageResult(outcome, () => {
          if (outcome.status === "done" || outcome.status === "killed") return outcome.status;
          return typeof outcome.reason === "string" ? outcome.reason : outcome.reason.kind;
        }));
      } else {
        throw new ApiError(404, "Unknown API path.");
      }
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      reply(response, error instanceof ApiError ? error.status : 502, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * Serves the browser guest on loopback. With a FABRIC_HOME, the page can also
 * list that machine's providers and submit fleet and workspace jobs through it.
 */
export async function startBrowserUi(directory: string, { home }: { home?: string } = {}) {
  const missing = (file: string) => access(resolve(directory, file)).then(() => false, () => true);
  // In order, so a build missing several files always names the same one. A packed CLI keeps the kernel in node/.
  for (const file of ["client/index.html", "web/mf-manifest.json", "web/unkernel.wasm"]) {
    if (await missing(file) && (file !== "web/unkernel.wasm" || await missing("node/unkernel.wasm"))) {
      throw new Error(`Missing ${resolve(directory, file)}. Run npm run build or select a built directory with --build-dir.`);
    }
  }
  const token = randomBytes(32).toString("base64url");
  let origin = "";
  const server = await serve(directory, home === undefined ? {} : { api: fabricApi(home, token, () => origin) });
  origin = server.origin;
  const url = new URL("/?guest", origin);
  if (home !== undefined) url.hash = `session=${token}`;
  return { url, close: server.close };
}

export async function openCommand(args: string[]) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        "build-dir": { type: "string" },
        "no-browser": { type: "boolean" },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const ui = await startBrowserUi(values["build-dir"] ?? buildDir, { home: fabricHome() });
  console.log(ui.url.href);
  try {
    if (values["no-browser"]) {
      await new Promise<never>(() => {});
      return;
    }
    const { chromium } = await import(/* webpackIgnore: true */ "playwright");
    const browser = await chromium.launch({
      headless: false,
      ...(process.env.CHROMIUM_EXECUTABLE && { executablePath: process.env.CHROMIUM_EXECUTABLE }),
    }).catch(error => {
      throw new Error(`Could not open Chromium. Run npx playwright install chromium, or pass --no-browser to open the URL yourself.\n${error.message}`);
    });
    try {
      const page = await browser.newPage();
      const closed = new Promise<void>(done => page.once("close", () => done()));
      await page.goto(ui.url.href);
      await closed;
    } finally {
      await browser.close();
    }
  } finally {
    await ui.close();
  }
}

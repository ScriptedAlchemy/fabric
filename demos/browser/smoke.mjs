import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { launchChromium } from "../consumer/chromium.mjs";
import { startBrowserUi } from "@fabric/cli/open";
import { mainModule } from "../../packages/cli/src/build-dir.ts";
import { localMembership } from "../../packages/cli/src/local-membership.ts";

const directory = process.env.UNKERNEL_BUILD_DIR ?? "dist";

// Two loopback providers: alpha is the seed and this machine, beta owns /workspace/beta and approves alpha.
// fabric open runs with alpha's FABRIC_HOME, so the page submits as alpha.
async function fleetChecks(browser) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabric-open-smoke-")));
  const membership = localMembership(root);
  let open;
  try {
    const unenrolled = await startBrowserUi(directory, { home: join(root, "unenrolled") });
    try {
      const page = await browser.newPage();
      await page.goto(unenrolled.url.href);
      await page.locator('#fabric-status[data-fabric="unavailable"]').waitFor();
      assert.match(await page.locator("#fabric-status").textContent(), /fleet is unavailable\. No running Fabric provider at .*This tab can still run its own guest\./);
      assert.equal(await page.getByRole("button", { name: "Run command" }).isDisabled(), false);
      await page.close();
    } finally { await unenrolled.close(); }

    await mkdir(join(root, "beta"));
    await writeFile(join(root, "beta", "marker"), "workspace-marker\n");
    const alpha = await membership.up("alpha", {});
    const beta = await membership.join("alpha", "beta", { beta: join(root, "beta") });
    await membership.call("beta", "approve", alpha, "--workspace-commands");

    open = spawn(process.execPath, [mainModule, "open", "--no-browser", "--build-dir", directory], {
      env: { ...process.env, FABRIC_HOME: membership.home("alpha") }, stdio: ["ignore", "pipe", "inherit"],
    });
    const [line] = await once(createInterface({ input: open.stdout }), "line", { signal: AbortSignal.timeout(15_000) });
    const url = new URL(line);
    assert.equal(url.hostname, "127.0.0.1");
    const token = new URLSearchParams(url.hash.slice(1)).get("session");
    assert.ok(token, `fabric open printed no session token: ${line}`);

    const api = new URL("/api/providers", url);
    assert.equal((await fetch(api, { method: "POST", headers: { origin: url.origin } })).status, 401);
    assert.equal((await fetch(api, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: "http://evil.test" } })).status, 403);

    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url.href);
    await page.locator('#fabric-status[data-fabric="available"]').waitFor({ timeout: 30_000 });
    const providers = await page.getByRole("list", { name: "Providers" }).getByRole("listitem").allTextContents();
    assert.deepEqual(providers.map(item => item.split(" · ")[0]).sort(), ["alpha", "beta"]);
    assert.ok(providers.some(item => item === `alpha · ready · ${alpha}`), providers.join("\n"));
    assert.ok(providers.some(item => item === `beta · ready · ${beta}`), providers.join("\n"));

    const status = page.getByRole("status");
    const where = page.getByRole("combobox", { name: "Run on" });
    const command = page.getByRole("textbox", { name: "Linux shell command" });
    const run = page.getByRole("button", { name: "Run command" });
    const result = page.getByRole("region", { name: "Command result" });
    const read = name => result.locator(`pre[aria-labelledby="guest-${name}"]`).textContent();
    const finish = async () => {
      await page.locator('[role="status"]:is([data-state="finished"], [data-state="failed"])').waitFor({ timeout: 95_000 });
      return status.textContent();
    };

    await where.selectOption("fleet");
    await command.fill("uname -sm");
    await run.click();
    assert.match(await finish(), /^Command exited with code 0 on (alpha|beta) \((?:native-vm|wasm)\)\.$/);
    const fleetReceipt = JSON.parse(await read("receipt"));
    assert.equal(fleetReceipt.kind, "guest");
    assert.ok([alpha, beta].includes(fleetReceipt.provider.id), JSON.stringify(fleetReceipt));
    // Both providers are on this host; native guests use its architecture, while Wasm guests use ARM64.
    const architecture = fleetReceipt.backend.kind === "native-vm" && process.arch === "x64" ? "x86_64" : "aarch64";
    assert.equal(await read("stdout"), `Linux ${architecture}\n`);
    console.log(`Fleet job from the page: ${(await read("stdout")).trim()} on ${fleetReceipt.provider.name} (${fleetReceipt.backend.kind})`);

    await where.selectOption("/workspace/beta");
    await command.fill("cat marker; pwd; echo to-stderr >&2; exit 3");
    await run.click();
    assert.equal(await finish(), "Command exited with code 3 on beta (process).");
    assert.equal(await read("stdout"), `workspace-marker\n${join(root, "beta")}\n`);
    assert.equal(await read("stderr"), "to-stderr\n");
    const workspaceReceipt = JSON.parse(await read("receipt"));
    assert.equal(workspaceReceipt.kind, "process");
    assert.equal(workspaceReceipt.provider.id, beta);
    assert.equal(workspaceReceipt.cwd, "/workspace/beta");
    console.log(`Workspace command from the page: exit 3 on ${workspaceReceipt.provider.name} (${workspaceReceipt.backend.kind}) in ${workspaceReceipt.cwd}`);
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    open?.kill("SIGTERM");
    try { await membership.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
const browser = await launchChromium();
if (!browser) {
  console.log("﹣ fabric open demo # needs Chromium");
} else {
  let ui;
  try {
    ui = await startBrowserUi(directory);
    assert.equal(ui.url.hostname, "127.0.0.1");
    const isolated = await browser.newPage();
    const errors = [];
    isolated.on("pageerror", error => errors.push(error.message));
    const requests = [];
    isolated.on("request", request => requests.push(request.url()));
    await isolated.goto(ui.url.href);
    const status = isolated.getByRole("status");
    const run = isolated.getByRole("button", { name: "Run command" });
    await isolated.getByRole("textbox", { name: "Linux shell command" }).fill("uname -sm; printf '%s\\n' browser-smoke");
    await run.click();
    const result = isolated.getByRole("region", { name: "Command result" });
    await result.waitFor({ timeout: 95_000 });
    const read = name => result.locator(`pre[aria-labelledby="guest-${name}"]`).textContent();
    assert.equal(await status.textContent(), "Command exited with code 0.");
    assert.equal(await read("stdout"), "Linux aarch64\nbrowser-smoke\n");
    assert.equal(await read("stderr"), "");
    const receipt = JSON.parse(await read("receipt"));
    const expectedImage = createHash("sha256").update(await readFile(join(directory, "web/unkernel.wasm"))).digest("hex");
    assert.equal(receipt.backend, "browser-wasm");
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.imageSha256, expectedImage);
    for (const path of ["/web/unkernel.wasm", "/web/mf-manifest.json", "/web/remoteEntry.js"]) {
      assert.ok(requests.some(url => new URL(url).pathname === path), `Missing browser request for ${path}`);
    }

    await isolated.getByRole("textbox", { name: "Linux shell command" }).fill("echo expected-error >&2; exit 7");
    await run.click();
    await isolated.locator('[data-state="finished"]').waitFor({ timeout: 95_000 });
    assert.equal(await status.textContent(), "Command exited with code 7.");
    assert.equal(await read("stdout"), "");
    assert.equal(await read("stderr"), "expected-error\n");
    assert.equal(JSON.parse(await read("receipt")).exitCode, 7);
    assert.deepEqual(errors, []);

    // Trigger the command deadline while the guest is waiting for its remote.
    const timed = await browser.newPage();
    try {
      await timed.goto(ui.url.href);
      await timed.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const controller = new AbortController();
        AbortSignal.timeout = ms => ms === 90_000 ? controller.signal : timeout(ms);
        window.expireCommand = () => controller.abort(new DOMException("Command deadline expired", "TimeoutError"));
      });
      const loading = Promise.withResolvers();
      await timed.route("**/web/mf-manifest.json", async route => {
        await timed.evaluate(() => window.expireCommand());
        await route.abort();
        loading.resolve();
      });
      await timed.getByRole("textbox", { name: "Linux shell command" }).fill("uname");
      const timedRun = timed.getByRole("button", { name: "Run command" });
      await timedRun.click();
      await timed.locator('[data-state="failed"]').waitFor();
      await loading.promise;
      assert.equal(await timed.getByRole("status").textContent(), "Command deadline expired");
      assert.equal(await timedRun.isEnabled(), true);
    } finally {
      await timed.close();
    }

    const blocked = await browser.newPage();
    const guestRequests = [];
    blocked.on("request", request => {
      if (new URL(request.url()).pathname.startsWith("/web/")) guestRequests.push(request.url());
    });
    await blocked.route(ui.url.href, async route => {
      const response = await route.fetch();
      const headers = response.headers();
      delete headers["cross-origin-opener-policy"];
      delete headers["cross-origin-embedder-policy"];
      await route.fulfill({ response, headers });
    });
    await blocked.goto(ui.url.href);
    await blocked.locator('[data-state="blocked"]').waitFor();
    assert.equal(await blocked.evaluate(() => crossOriginIsolated), false);
    const diagnostic = await blocked.getByRole("status").textContent();
    assert.match(diagnostic, /Cross-Origin-Opener-Policy: same-origin/);
    assert.match(diagnostic, /Cross-Origin-Embedder-Policy: require-corp/);
    assert.equal(await blocked.getByRole("button", { name: "Run command" }).isDisabled(), true);
    assert.equal(await blocked.getByRole("region", { name: "Command result" }).count(), 0);
    assert.deepEqual(guestRequests, []);
    assert.equal(await blocked.locator("#fabric-status").getAttribute("data-fabric"), "unavailable");
    assert.match(await blocked.locator("#fabric-status").textContent(), /fleet is unavailable\. This page was not opened by fabric open/);

    await fleetChecks(browser);
    console.log("Browser smoke passed. Chromium ran Linux commands in the tab, on the fleet and in a workspace, reported their exits and receipts, refused API calls without the session token, and blocked guest boot without isolation headers.");
  } finally {
    try { await browser.close(); }
    finally { await ui?.close(); }
  }
}

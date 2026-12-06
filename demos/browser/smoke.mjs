import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { startBrowserUi } from "../../packages/cli/src/open.ts";

const directory = process.env.UNKERNEL_BUILD_DIR ?? "dist";
const ui = await startBrowserUi(directory);
try {
  assert.equal(ui.url.hostname, "127.0.0.1");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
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
    console.log("Browser smoke passed. Chromium ran Linux commands, reported their exits, and blocked guest boot without isolation headers.");
  } finally {
    await browser.close();
  }
} finally {
  await ui.close();
}

import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { serve } from "@fabric/provider/serve";
import { buildDir } from "./build-dir.ts";
import { UsageError } from "./usage.ts";

export async function startBrowserUi(directory: string) {
  const missing = (file: string) => access(resolve(directory, file)).then(() => false, () => true);
  // In order, so a build missing several files always names the same one. A packed CLI keeps the kernel in node/.
  for (const file of ["client/index.html", "web/mf-manifest.json", "web/unkernel.wasm"]) {
    if (await missing(file) && (file !== "web/unkernel.wasm" || await missing("node/unkernel.wasm"))) {
      throw new Error(`Missing ${resolve(directory, file)}. Run npm run build or select a built directory with --build-dir.`);
    }
  }
  const server = await serve(directory);
  return { url: new URL("/?guest", server.origin), close: server.close };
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
  const ui = await startBrowserUi(values["build-dir"] ?? buildDir);
  console.log(ui.url.href);
  try {
    if (values["no-browser"]) {
      await new Promise<never>(() => {});
      return;
    }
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

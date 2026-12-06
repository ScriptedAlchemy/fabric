import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@fabric/provider/serve";

export async function startBrowserUi(directory: string) {
  await Promise.all(["client/index.html", "web/mf-manifest.json", "web/unkernel.wasm"].map(async file => {
    const path = resolve(directory, file);
    await access(path).catch(() => { throw new Error(`Missing ${path}. Run npm run build or select a built directory with --build-dir.`); });
  }));
  const server = await serve(directory);
  return { url: new URL("/?guest", server.origin), close: server.close };
}

export async function openCommand(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "build-dir": { type: "string" },
      "no-browser": { type: "boolean" },
    },
  });
  const ui = await startBrowserUi(values["build-dir"] ?? process.env.UNKERNEL_BUILD_DIR ?? "dist");
  console.log(ui.url.href);
  try {
    if (values["no-browser"]) {
      await new Promise<never>(() => {});
      return;
    }
    const { chromium } = await import("playwright");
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

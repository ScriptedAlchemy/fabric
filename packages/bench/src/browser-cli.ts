import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { browserAdapter, browserBenchmark, browserProvider } from "./browser.ts";
import { isCount } from "./derive.ts";
import { formatReport, runBenchmark, writeRecord } from "./index.ts";

type StartBrowserUi = (directory: string) => Promise<{ url: URL; close(): Promise<void> }>;

export async function browserBenchmarkCommand(args: string[], startBrowserUi: StartBrowserUi, {
  buildDir = process.env.UNKERNEL_BUILD_DIR ?? "dist",
  resultsDir = "demos/cluster/results",
} = {}) {
  const { values } = parseArgs({
    args,
    options: {
      rounds: { type: "string", default: "3" },
      out: { type: "string", default: resultsDir },
      json: { type: "boolean" },
      "build-dir": { type: "string" },
    },
  });
  const rounds = Number(values.rounds);
  if (!/^\d+$/.test(values.rounds) || !isCount(rounds)) throw new Error("--rounds must be a positive integer");
  const ui = await startBrowserUi(values["build-dir"] ?? buildDir);
  try {
    const launch = await chromium.launch({
      ...(process.env.CHROMIUM_EXECUTABLE && { executablePath: process.env.CHROMIUM_EXECUTABLE }),
    }).then(browser => ({ browser, unavailable: undefined }), (error: unknown) => ({
      browser: undefined,
      unavailable: `Could not launch Chromium. Run npx playwright install chromium.\n${error instanceof Error ? error.message : String(error)}`,
    }));
    const { browser, unavailable } = launch;
    try {
      const page = await browser?.newPage();
      if (page) {
        await page.goto(ui.url.href);
        await page.locator('#guest-command [data-state]:not([data-state="checking"])').waitFor();
      }
      const provider = await browserProvider(browser !== undefined);
      const adapter = browserAdapter(provider, page);
      const record = await runBenchmark(browserBenchmark(browser?.version(), unavailable), adapter, rounds);
      const path = await writeRecord(record, resolve(values.out));
      if (values.json) {
        console.log(JSON.stringify(record, null, 2));
        console.error(`Record written to ${path}`);
      } else {
        console.log(formatReport(record));
        console.log(`Record written to ${path}`);
      }
      return record.runs.every(run => run.status === "passed") ? 0 : 1;
    } finally {
      await browser?.close();
    }
  } finally {
    await ui.close();
  }
}

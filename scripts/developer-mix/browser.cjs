const { execFileSync } = require("node:child_process");
const { chromium } = require("/opt/reader/node_modules/playwright");
const { marked } = require("/opt/reader/node_modules/marked");
const { readFileSync, readdirSync } = require("node:fs");

async function browse() {
  const start = performance.now();
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, deviceScaleFactor: 2 });
    const directory = "/work/docs";
    const docs = ["/work/rspack/README.md", "/work/README.md",
      ...readdirSync(directory, { recursive: true }).filter(name => name.endsWith(".md")).sort().map(name => directory + "/" + name)];
    await page.route("**/*", route => route.abort());
    for (const file of docs) {
      const before = performance.now();
      await page.setContent(marked.parse(readFileSync(file, "utf8")));
      const title = await page.locator("h1,h2").first().innerText();
      if (!title.trim()) throw new Error("Empty document " + file);
      const renderedMs = performance.now() - start;
      for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const image = await page.screenshot();
        if (image.readUInt32BE(16) !== width * 2) throw new Error("Wrong viewport for " + file);
      }
      const pdf = await page.pdf({ format: "A4" });
      if (pdf.subarray(0, 5).toString() !== "%PDF-") throw new Error("Invalid print output");
      const text = execFileSync("pdftotext", ["-", "-"], { input: pdf, encoding: "utf8" });
      const compact = value => value.normalize("NFKC").replace(/\s+/g, "");
      if (!compact(text).includes(compact(title))) throw new Error("Missing printed heading for " + file);
      console.log(JSON.stringify({ file, title, renderedMs, pageMs: performance.now() - before, bytes: pdf.length }));
    }
  } finally {
    await browser.close();
  }
}
browse().catch(error => { console.error(error); process.exitCode = 1; });

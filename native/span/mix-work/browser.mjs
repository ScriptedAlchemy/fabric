import { execFile } from "node:child_process";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execute = promisify(execFile);
const pages = "/opt/span/pages";
const documents = 23;
const copies = 4;
const key = i => `span-document-${String(i).padStart(2, "0")}`;

async function prepare() {
  const require = createRequire("/opt/span/project/package.json");
  const markdown = require("markdown-it")();
  const paths = (await Array.fromAsync(glob("**/*.md", {
    exclude: ["third_party/**", "demos/cluster/results/**", "node_modules/**"],
  }))).sort();
  if (paths.length !== documents) throw new Error(`Expected ${documents} Markdown inputs, got ${paths.length}`);
  await mkdir(pages);
  for (const [index, path] of paths.entries()) {
    const html = markdown.render(await readFile(path, "utf8"));
    await writeFile(join(pages, `${index}.html`), `<!doctype html>
<html><meta charset="utf-8"><title>${path}</title>
<style>main { font: 14px sans-serif; } pre { white-space: pre-wrap; } img { max-width: 100%; }</style>
<main><h1>${key(index)} ${path}</h1>${html}</main></html>`);
  }
}

async function print(scratch) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--disable-dev-shm-usage"] });
  try {
    const context = await browser.newContext({ offline: true });
    const page = await context.newPage();
    for (let copy = 0; copy < copies; copy++) {
      for (let i = 0; i < documents; i++) {
        await page.goto(pathToFileURL(join(pages, `${i}.html`)).href);
        const file = join(scratch, `${copy}-${i}.pdf`);
        await page.pdf({ path: file, format: "A4", printBackground: true });
        const { stdout } = await execute("pdftotext", [file, "-"]);
        if (!stdout.includes(key(i))) throw new Error(`Printed PDF omitted ${key(i)}`);
        console.log(`${copy} ${key(i)}`);
      }
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[2] === "prepare") await prepare();
else await print(process.argv[2]);

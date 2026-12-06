import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));

// Repository markdown, including new unignored files. Two trees are left out:
// lab/ is private and never public, and third_party/ is vendored upstream text
// whose links follow the upstream repository's layout, not this one.
function markdownFiles() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, env, encoding: "utf8" }).split("\0"))].filter(path =>
    /\.md$/i.test(path) && !path.startsWith("lab/") && !path.startsWith("third_party/") &&
    existsSync(resolve(root, path)));
}

// Lines outside fenced code blocks. Link scanning blanks inline code spans so
// their contents are not read as links; headings keep them, because GitHub
// includes inline code text in the anchor.
function proseLines(text, { keepCode = false } = {}) {
  let fence;
  return text.split(/\r?\n/).map(line => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const [, marker, suffix] = delimiter;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) fence = undefined;
      return "";
    }
    if (fence) return "";
    return keepCode ? line : line.replace(/(`+)(?:(?!\1).)+?\1/g, match => " ".repeat(match.length));
  });
}

// GitHub's heading anchors: rendered text, lowercased, punctuation other than
// - and _ dropped, spaces turned into -, and -1, -2 … on repeats.
function slug(heading) {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/ /g, "-");
}

const anchorCache = new Map();
function anchors(path) {
  if (anchorCache.has(path)) return anchorCache.get(path);
  const found = new Set();
  const seen = new Map();
  for (const line of proseLines(readFileSync(path, "utf8"), { keepCode: true })) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      const base = slug(heading[1]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      found.add(count ? `${base}-${count}` : base);
    }
    for (const [, id] of line.matchAll(/<a\s[^>]*(?:name|id)="([^"]+)"/g)) found.add(id);
  }
  anchorCache.set(path, found);
  return found;
}

function links(line) {
  const targets = [];
  for (const match of line.matchAll(/\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+"[^"]*")?\s*\)/g)) targets.push(match[1].replace(/^<|>$/g, ""));
  const definition = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
  if (definition) targets.push(definition[1].replace(/^<|>$/g, ""));
  for (const match of line.matchAll(/<(?:a|img)\s[^>]*(?:href|src)="([^"]+)"/g)) targets.push(match[1]);
  return targets;
}

function brokenLinks() {
  const broken = [];
  for (const path of markdownFiles()) {
    const absolute = resolve(root, path);
    for (const [index, line] of proseLines(readFileSync(absolute, "utf8")).entries()) {
      for (const target of links(line)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
        const hash = target.indexOf("#");
        const file = decodeURIComponent((hash === -1 ? target : target.slice(0, hash)).replace(/\?.*$/, ""));
        const anchor = hash === -1 ? undefined : decodeURIComponent(target.slice(hash + 1));
        const destination = file ? resolve(file.startsWith("/") ? root : dirname(absolute), file.replace(/^\//, "")) : absolute;
        const where = `${path}:${index + 1} ${target}`;
        if (relative(root, destination).startsWith("..")) broken.push(`${where} leaves the repository`);
        else if (!existsSync(destination)) broken.push(`${where} names a missing file`);
        else if (anchor && /\.md$/i.test(destination) && statSync(destination).isFile() && !anchors(destination).has(anchor)) {
          broken.push(`${where} names a missing heading`);
        }
      }
    }
  }
  return broken;
}

test("GitHub heading slugs drop punctuation and keep - and _", () => {
  assert.equal(slug("Spread jobs across machines"), "spread-jobs-across-machines");
  assert.equal(slug("`fabric run --preset fleet`"), "fabric-run---preset-fleet");
  assert.equal(slug("Enrollment, restarts & routed networks"), "enrollment-restarts--routed-networks");
  assert.equal(slug("snake_case and [a link](x.md)"), "snake_case-and-a-link");
});

test("relative links and anchors in markdown resolve", () => {
  const broken = brokenLinks();
  assert.ok(!broken.length, `${broken.length} broken markdown links:\n${broken.join("\n")}`);
});

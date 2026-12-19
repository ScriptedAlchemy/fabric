import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix as path } from "node:path";
import test from "node:test";
import GithubSlugger from "github-slugger";
import MarkdownIt from "markdown-it";

const root = new URL("../", import.meta.url);
const markdown = new MarkdownIt({ html: true });
const vendor = "third_party/unkernel";
const siteDocs = `${vendor}/docs/`;
const tokensWithChildren = function* walk(tokens) {
  for (const token of tokens) {
    yield token;
    if (token.children) yield* walk(token.children);
  }
};
const fileUrl = file => new URL(file.split("/").map(encodeURIComponent).join("/"), root);
const read = file => readFileSync(fileUrl(file), "utf8");

function parseDocument(source) {
  const env = {};
  const tokens = markdown.parse(source, env);
  const slugger = new GithubSlugger();
  const anchors = new Set();
  const links = Object.values(env.references ?? {}).map(reference => reference.href);
  for (const [index, token] of tokens.entries()) {
    if (token.type === "heading_open") {
      const text = [...tokensWithChildren(tokens[index + 1].children)]
        .filter(inline => inline.type === "text" || inline.type === "code_inline").map(inline => inline.content).join("");
      anchors.add(slugger.slug(text));
    }
  }
  for (const token of tokensWithChildren(tokens)) {
    if (token.type === "link_open") links.push(token.attrGet("href"));
    if (token.type === "image") links.push(token.attrGet("src"));
    if (token.type === "html_block" || token.type === "html_inline") {
      const html = token.content.replace(/<!--[\s\S]*?-->/g, "");
      for (const [, tag, attributes] of html.matchAll(/<([a-z][\w:-]*)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi)) {
        for (const [, key, quoted, singleQuoted, unquoted] of attributes.matchAll(/\s(href|src|id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/gi)) {
          const value = markdown.utils.unescapeAll(quoted ?? singleQuoted ?? unquoted);
          const attribute = key.toLowerCase();
          if (attribute === "href" || attribute === "src") links.push(value);
          if (attribute === "id" || (attribute === "name" && tag.toLowerCase() === "a")) anchors.add(value);
        }
      }
    }
  }
  return { links: new Set(links), anchors };
}

test("heading anchors follow GitHub: punctuation other than - and _ dropped, inline code and link text kept", () => {
  const anchors = source => [...parseDocument(source).anchors];
  assert.deepEqual(anchors("# Spread jobs across machines"), ["spread-jobs-across-machines"]);
  assert.deepEqual(anchors("# `fabric run --preset fleet`"), ["fabric-run---preset-fleet"]);
  assert.deepEqual(anchors("# Enrollment, restarts & routed networks"), ["enrollment-restarts--routed-networks"]);
  assert.deepEqual(anchors("# snake_case and [a link](x.md)"), ["snake_case-and-a-link"]);
  assert.deepEqual(anchors("# Notes\n\n# Notes"), ["notes", "notes-1"]);
});

test("relative links and anchors resolve in tracked Markdown", () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  // Tracked files and new unignored ones, so a link added in an uncommitted file is checked too.
  const files = new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, env, encoding: "utf8" })
    .split("\0").filter(file => file && existsSync(fileUrl(file))));
  const directories = new Set(["."]);
  const routes = new Map();
  for (const file of files) {
    for (let dir = path.dirname(file); dir !== "." && !directories.has(dir); dir = path.dirname(dir)) directories.add(dir);
    if (file.startsWith(siteDocs) && file.endsWith(".md")) {
      const route = file.slice(siteDocs.length, -3).replace(/(^|\/)\d+\./g, "$1").replace(/(^|\/)index$/, "");
      routes.set(`/${route.replace(/\/$/, "")}`, file);
    }
  }
  const parsed = new Map();
  function parse(file) {
    if (!parsed.has(file)) parsed.set(file, parseDocument(read(file)));
    return parsed.get(file);
  }
  function resolve(source, pathname) {
    if (!pathname) return source;
    if (!pathname.startsWith("/")) return path.normalize(path.join(path.dirname(source), pathname)).replace(/\/$/, "");
    if (source.startsWith(siteDocs)) {
      return routes.get(pathname.replace(/\/$/, "")) ??
        [`${vendor}/web/public${pathname}`, `${vendor}/assets${pathname}`].find(file => files.has(file));
    }
    return pathname.slice(1).replace(/\/$/, "") || ".";
  }
  function hasAnchor(target, fragment) {
    if (directories.has(target)) target = path.join(target, "README.md");
    if (!files.has(target)) return false;
    const lines = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(fragment);
    if (lines) {
      const first = Number(lines[1]);
      const last = Number(lines[2] ?? lines[1]);
      const content = read(target);
      const lineCount = content.split("\n").length - Number(content.endsWith("\n"));
      return first <= last && last <= lineCount;
    }
    return parse(target).anchors.has(fragment);
  }

  const failures = [];
  for (const source of files) {
    if (!/\.md$/i.test(source) || source.startsWith("demos/cluster/results/")) continue;
    for (const href of parse(source).links) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const pathname = decodeURIComponent(href.split(/[?#]/, 1)[0]);
      const target = resolve(source, pathname);
      const fragment = href.includes("#") ? decodeURIComponent(href.slice(href.indexOf("#") + 1)) : "";
      if (!target || (!files.has(target) && !directories.has(target)) || !existsSync(fileUrl(target))) {
        failures.push(`${source} → ${href}: missing target`);
      } else if (fragment && !hasAnchor(target, fragment)) {
        failures.push(`${source} → ${href}: missing anchor`);
      }
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

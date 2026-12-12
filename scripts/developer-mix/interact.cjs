const { createHash } = require("node:crypto");
const { createReadStream, readFileSync, realpathSync } = require("node:fs");
const { resolve } = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { parseArgs } = require("node:util");

const expectedDocumentSha256 = "332232467ecfa9bcd5cc7724c67469688a73b4ea8ab15a55914ffe321968d575";
const executable = "/usr/bin/chromium";
const configuration = {
  viewport: { width: 1200, height: 720 },
  point: { x: 600, y: 425 },
  wheelDelta: 380,
  fragment: "#trademarks-and-forks",
  heading: "Trademarks and forks",
  missing: "#missing-developer-mix-heading",
  cadenceMs: 400,
  confirmationTimeoutMs: 1500,
};
const url = "http://127.0.0.1/t3-readme";

async function identify(path) {
  const realPath = realpathSync(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(realPath)) hash.update(chunk);
  return { path, realPath, sha256: hash.digest("hex") };
}

async function withDriverTimeout(operation) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      operation(timer.signal),
      sleep(10_000, undefined, { signal: timer.signal, ref: false }).then(() => {
        throw new Error("Chromium driver did not respond");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

async function installReader({ viewport, point, wheelDelta, fragment, heading, missing, confirmationTimeoutMs }) {
  await document.fonts.ready;
  const root = document.querySelector("main");
  const target = root.querySelector(fragment);
  const link = root.querySelector(`a[href="${fragment}"]`);
  if (!link || target?.tagName !== "H2" || target.textContent !== heading ||
      document.querySelectorAll(fragment).length !== 1 || document.querySelector(missing) ||
      navigator.onLine || innerWidth !== viewport.width || innerHeight !== viewport.height || devicePixelRatio !== 1) {
    throw new Error("Unexpected README, network state, or viewport");
  }
  const frame = () => new Promise(requestAnimationFrame);
  const targetIsVisible = box => box.left >= 0 && box.right <= innerWidth &&
    box.top >= 0 && box.bottom <= innerHeight && target.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
    target.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  const state = () => {
    const box = target.getBoundingClientRect();
    return {
      scrollY, hash: location.hash, visibility: document.visibilityState,
      heading: document.querySelector(fragment) === target ? target.textContent : null,
      headingTop: box.top, headingBottom: box.bottom, headingVisible: targetIsVisible(box),
    };
  };
  let hit;
  window.reader = {
    async prepare(action, broken) {
      link.setAttribute("href", broken && action === "fragment" ? missing : fragment);
      history.replaceState(null, "", location.pathname);
      scrollTo(0, 0);
      await frame();
      await frame();
      const baseline = state();
      const dispatchPoint = action === "wheel" ? point : Array.from(link.getClientRects(), box => ({
        x: Math.floor(box.left + box.width / 2),
        y: Math.floor(box.top + box.height / 2),
      })).find(({ x, y }) => link.contains(document.elementFromPoint(x, y)));
      hit = dispatchPoint && document.elementFromPoint(dispatchPoint.x, dispatchPoint.y);
      if (baseline.scrollY || baseline.hash || baseline.heading !== heading || baseline.headingTop < innerHeight ||
          baseline.visibility !== "visible" || !root.contains(hit) ||
          document.documentElement.scrollHeight - innerHeight < wheelDelta) {
        return { baseline, reason: "Invalid reset state or input hit target" };
      }
      return { baseline, point: dispatchPoint, hit: hit.tagName };
    },
    arm(action, point, broken) {
      const wheel = action === "wheel";
      const type = wheel ? "wheel" : "click";
      const suppressWheel = wheel && broken;
      const frames = [];
      const armedMs = performance.now();
      let trustedInput;
      let stableFrames = 0;
      let animation;
      const captureInput = event => {
        if (!event.isTrusted || event.clientX !== point.x || event.clientY !== point.y ||
            !event.composedPath().includes(root) ||
            (wheel ? event.deltaMode !== 0 || event.deltaX !== 0 || event.deltaY !== wheelDelta :
              event.button !== 0 || !event.composedPath().includes(link))) return;
        if (suppressWheel) event.preventDefault();
        trustedInput = {
          type, isTrusted: event.isTrusted, eventMs: event.timeStamp, listenerMs: performance.now(),
          x: event.clientX, y: event.clientY, target: event.target.tagName,
          ...(wheel ? { deltaY: event.deltaY, prevented: event.defaultPrevented } : { href: link.getAttribute("href") }),
        };
      };
      const baseline = state();
      if (baseline.scrollY || baseline.hash || baseline.visibility !== "visible" ||
          baseline.headingTop < innerHeight || baseline.heading !== heading ||
          document.elementFromPoint(point.x, point.y) !== hit) {
        throw new Error("Action baseline changed before dispatch");
      }
      this.result = new Promise(done => {
        const finish = (outcome, reason) => {
          clearTimeout(timer);
          cancelAnimationFrame(animation);
          removeEventListener(type, captureInput, true);
          done({ outcome, reason, observed: state(), trustedInput, armedMs, frames });
        };
        const timeout = () => finish("timeout", trustedInput ?
          "Expected state did not persist through two further frames" : "Matching trusted input was absent");
        const observe = stampMs => {
          const observed = state();
          const callbackMs = performance.now();
          const previous = frames.at(-1);
          frames.push({ stampMs, callbackMs, ...observed });
          if (observed.visibility !== "visible") return finish("error", "Document lost visibility");
          if (callbackMs - armedMs >= confirmationTimeoutMs) return timeout();
          if (trustedInput && observed.hash && (wheel || observed.hash !== fragment)) {
            return finish("wrong-state", "Unexpected fragment");
          }
          const expected = trustedInput && (wheel ? observed.scrollY === wheelDelta :
            observed.hash === fragment && observed.scrollY > 0 && observed.heading === heading && observed.headingVisible);
          stableFrames = expected && (!previous || stampMs > previous.stampMs) ? stableFrames + 1 : 0;
          if (stableFrames === 3) return finish("confirmed");
          animation = requestAnimationFrame(observe);
        };
        const timer = setTimeout(timeout, confirmationTimeoutMs);
        this.cancel = () => finish("missed", "Dispatch slot expired");
        addEventListener(type, captureInput, { capture: true, passive: !suppressWheel });
        animation = requestAnimationFrame(observe);
      });
    },
  };
  const warmFrames = [];
  for (let i = 0; i < 6; i++) warmFrames.push(await frame());
  return { warmFrames, observed: state() };
}

async function main() {
  const { values } = parseArgs({ options: {
    "self-check": { type: "boolean" },
    readme: { type: "string", default: "/work/README.md" },
    executable: { type: "string", default: executable },
    "reader-modules": { type: "string", default: "/opt/reader/node_modules" },
  } });
  const selfCheck = Boolean(values["self-check"]);
  const actions = selfCheck ? ["wheel", "fragment"] : Array.from({ length: 5 }, () => ["wheel", "fragment"]).flat();
  const record = {
    mode: selfCheck ? "self-check" : "workload", documentSha256: null, configuration,
    errors: [],
    actions: actions.map((action, index) => ({
      sequence: index + 1, action, scheduledMs: null, dispatchMs: null, observed: null,
      outcome: "missed", reason: "Reader did not reach this slot",
    })),
  };
  let browser;
  try {
    const readme = readFileSync(values.readme);
    record.documentSha256 = createHash("sha256").update(readme).digest("hex");
    if (record.documentSha256 !== expectedDocumentSha256) {
      throw new Error("Pinned T3 Code README digest mismatch");
    }
    const { chromium } = require(resolve(values["reader-modules"], "playwright"));
    const { Marked } = require(resolve(values["reader-modules"], "marked"));
    const parser = new Marked({ renderer: {
      heading({ text, depth, tokens }) {
        const id = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
    } });
    const content = parser.parse(readme.toString()).replace(/<img\b[^>]*>/gi, "");
    const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<style>html{scroll-behavior:auto}body{max-width:880px;margin:24px auto;font:16px/1.5 system-ui}
pre,code{font-family:monospace}table{border-collapse:collapse}td,th{padding:4px 9px;border:1px solid #aaa}</style>
<main>${content}</main></html>`;
    record.browser = { executable: await identify(values.executable) };
    if (process.platform === "linux" && values.executable === executable) {
      record.browser.binary = await identify("/usr/lib/chromium/chromium");
    }
    browser = await chromium.launch({ executablePath: record.browser.executable.path, headless: true });
    record.browser.version = browser.version();
    const context = await browser.newContext({
      viewport: configuration.viewport, deviceScaleFactor: 1, offline: true, serviceWorkers: "block",
    });
    let served = false;
    await context.route("**/*", async route => {
      const request = route.request();
      if (!served && request.isNavigationRequest() && request.method() === "GET" && request.url() === url) {
        served = true;
        await route.fulfill({ body: html, contentType: "text/html; charset=utf-8",
          headers: { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" } });
      } else {
        record.errors.push("Blocked unexpected request: " + request.url());
        await route.abort();
      }
    });
    const page = await context.newPage();
    page.on("pageerror", error => record.errors.push(String(error)));
    page.on("crash", () => record.errors.push("Chromium page crashed"));
    await page.goto(url);
    record.warm = await withDriverTimeout(() => page.evaluate(installReader, configuration));

    const interval = configuration.cadenceMs + (selfCheck ? configuration.confirmationTimeoutMs : 0);
    const driverStart = performance.now();
    const firstSlot = driverStart + configuration.cadenceMs;
    for (const sample of record.actions) sample.scheduledMs = firstSlot + (sample.sequence - 1) * interval;
    const cpuStart = process.cpuUsage();
    for (const sample of record.actions) {
      const slotEnd = sample.scheduledMs + interval;
      sample.reason = "Dispatch slot expired";
      if (performance.now() >= slotEnd) continue;
      try {
        await withDriverTimeout(async signal => {
          const prepared = await page.evaluate(([action, broken]) => window.reader.prepare(action, broken),
            [sample.action, selfCheck]);
          signal.throwIfAborted();
          sample.observed = prepared.baseline;
          if (prepared.reason) throw new Error(prepared.reason);
          sample.baseline = prepared.baseline;
          sample.point = prepared.point;
          sample.hit = prepared.hit;
          await page.mouse.move(sample.point.x, sample.point.y);
          const waitMs = sample.scheduledMs - performance.now();
          if (waitMs > 0) await sleep(Math.ceil(waitMs));
          signal.throwIfAborted();
          if (performance.now() >= slotEnd) return;
          await page.evaluate(args => window.reader.arm(...args), [sample.action, sample.point, selfCheck]);
          signal.throwIfAborted();
          const dispatchMs = performance.now();
          if (dispatchMs >= slotEnd) {
            await page.evaluate(() => window.reader.cancel());
            return;
          }
          sample.dispatchMs = dispatchMs;
          if (sample.action === "wheel") await page.mouse.wheel(0, configuration.wheelDelta);
          else await page.mouse.click(sample.point.x, sample.point.y);
          const result = await page.evaluate(() => window.reader.result);
          signal.throwIfAborted();
          Object.assign(sample, result);
          if (sample.outcome === "confirmed" && !selfCheck) {
            sample.confirmedDurationMs = performance.now() - dispatchMs;
          }
        });
      } catch (error) {
        sample.outcome = "error";
        sample.reason = String(error);
        break;
      }
    }
    record.driver = { elapsedMs: performance.now() - driverStart, cpuMicroseconds: process.cpuUsage(cpuStart) };
  } catch (error) {
    record.errors.push(String(error));
  } finally {
    if (browser) await browser.close().catch(error => record.errors.push(String(error)));
  }
  const [wheel, fragment] = record.actions;
  record.ok = record.errors.length === 0 && (selfCheck ?
    wheel.outcome === "timeout" && wheel.trustedInput?.prevented && wheel.observed.scrollY === 0 &&
    wheel.observed.hash === "" && fragment.outcome === "wrong-state" && fragment.trustedInput?.href === configuration.missing &&
    fragment.observed.hash === configuration.missing && fragment.observed.scrollY === 0 :
    record.actions.every(sample => sample.outcome === "confirmed" && Number.isFinite(sample.confirmedDurationMs)));
  console.log(JSON.stringify(record));
  if (!record.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

import { expect, test } from "@rstest/core";
import { skipReason } from "../capability-test.ts";

declare const __FABRIC_RSTEST_BROWSER_SKIP__: string | false;
const reason = __FABRIC_RSTEST_BROWSER_SKIP__;

async function expectBoot(action: () => Promise<void>) {
  const button = document.querySelector<HTMLButtonElement>("#remote-form button[type='submit']")!;
  const done = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!button.disabled) done.resolve();
  });
  observer.observe(button, { attributeFilter: ["disabled"] });
  try {
    await action();
    await done.promise;
    expect(document.querySelector<HTMLOutputElement>("#remote-form output")?.value).toBe("Linux aarch64");
  } finally {
    observer.disconnect();
  }
}

test.skipIf(Boolean(reason))("the built browser form boots HTTP and disk remotes in Chromium", skipReason(reason), async ({ onTestFinished }) => {
  const { page } = await import("@rstest/browser");
  const origin = process.env.FABRIC_RSTEST_ORIGIN;
  const directory = process.env.FABRIC_RSTEST_DIRECTORY;
  if (!origin || !directory) throw new Error("The Federation setup did not publish its assets");
  expect(globalThis.crossOriginIsolated).toBe(true);

  const errorEvents: unknown[] = [];
  const listeners = new AbortController();
  addEventListener("error", event => errorEvents.push(event.error ?? event.message), { signal: listeners.signal });
  addEventListener("unhandledrejection", event => errorEvents.push(event.reason), { signal: listeners.signal });
  onTestFinished(() => listeners.abort());

  const response = await fetch(origin);
  expect(response.ok).toBe(true);
  const html = new DOMParser().parseFromString(await response.text(), "text/html");
  document.body.append(...html.body.children);
  for (const tag of html.querySelectorAll("script[src]")) {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    script.src = new URL(tag.getAttribute("src") ?? "", origin).href;
    const loaded = new Promise<void>((resolve, reject) => {
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(`Unable to load ${script.src}`));
    });
    document.head.append(script);
    await loaded;
  }

  await page.getByRole("textbox", { name: "HTTP manifest" }).fill(new URL("/web/mf-manifest.json", origin).href);
  await expectBoot(() => page.getByRole("button", { name: "Boot HTTP remote" }).click());
  const bootAsset = Number(process.env.FABRIC_RSTEST_CPUS) > 1 && navigator.hardwareConcurrency > 1
    ? process.env.FABRIC_RSTEST_SMP_ASSET : "unkernel.wasm";
  for (const asset of ["mf-manifest.json", "remoteEntry.js", bootAsset]) {
    expect(performance.getEntriesByName(new URL(`/web/${asset}`, origin).href).length, asset).toBeGreaterThan(0);
  }

  await expectBoot(() => page.getByLabel("Local remote directory").setInputFiles(`${directory}/web`));
  const diskAssets = performance.getEntriesByType("resource").filter(
    (entry): entry is PerformanceResourceTiming =>
      entry instanceof PerformanceResourceTiming && entry.name.startsWith(`${location.origin}/__disk/`) && entry.workerStart > 0,
  );
  for (const asset of ["mf-manifest.json", "remoteEntry.js", bootAsset]) {
    expect(diskAssets.some(entry => entry.name.endsWith(`/${asset}`) && entry.responseStatus === 200), asset).toBe(true);
  }
  expect(diskAssets.some(entry => entry.name.includes("/static/js/async/"))).toBe(true);
  expect(errorEvents).toEqual([]);
});

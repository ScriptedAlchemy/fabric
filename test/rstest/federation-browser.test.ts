import { expect } from "@rstest/core";
import { capabilityTest } from "./capability-test.ts";

const origin = process.env.FABRIC_RSTEST_ORIGIN;
const directory = process.env.FABRIC_RSTEST_DIRECTORY;
declare const __FABRIC_RSTEST_BROWSER_SKIP__: string | false;

capabilityTest("boots the web remote over HTTP and through the disk service worker in Chromium",
  __FABRIC_RSTEST_BROWSER_SKIP__, async ({ signal }) => {
  if (!origin || !directory) throw new Error("The federation setup did not publish its assets");
  expect(globalThis.crossOriginIsolated).toBe(true);
  const { page } = await import("@rstest/browser");
  const Effect = await import("effect/Effect");
  const { browserMachine } = await import("@fabric/client/browser");
  const boot = async (source: URL | FileList) => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const guest = yield* browserMachine(source, { cpus: 1, memoryMiB: 128, signal });
      return yield* Effect.promise(() => guest.exec("uname", ["-sm"], { signal }));
    })));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("Linux aarch64\n");
  };

  await boot(new URL("/web/mf-manifest.json", origin));
  for (const asset of ["mf-manifest.json", "remoteEntry.js", "unkernel.wasm"]) {
    expect(performance.getEntriesByName(new URL(`/web/${asset}`, origin).href).length).toBeGreaterThan(0);
  }

  const input = document.createElement("input");
  input.type = "file";
  input.webkitdirectory = true;
  document.body.append(input);
  try {
    await page.locator("input[webkitdirectory]").setInputFiles(`${directory}/web`);
    const files = input.files;
    if (!files?.length) throw new Error("Chromium selected no files from the built web remote");
    await boot(files);
    const diskAssets = performance.getEntriesByType("resource").filter(
      (entry): entry is PerformanceResourceTiming =>
        entry instanceof PerformanceResourceTiming && entry.name.startsWith(`${location.origin}/__disk/`) && entry.workerStart > 0,
    );
    for (const asset of ["mf-manifest.json", "remoteEntry.js", "unkernel.wasm"]) {
      expect(diskAssets.some(entry => entry.name.endsWith(`/${asset}`)), asset).toBe(true);
    }
    expect(diskAssets.some(entry => entry.name.includes("/static/js/async/"))).toBe(true);
  } finally {
    input.remove();
  }
});

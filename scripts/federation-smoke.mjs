import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { chromium } from "playwright";
import { createInstance } from "@module-federation/enhanced/runtime";
import { bootNodeMachine, nodeRemotes } from "@fabric/client/node";
import { serve } from "@fabric/provider/serve";
import { checkSharedFilesystem } from "./filesystem-smoke.mjs";

const directory = await mkdtemp(join(tmpdir(), "unkernel-federation-"));
// A fresh digest cache, so HTTP remotes must download their native artifacts.
process.env.XDG_CACHE_HOME = join(directory, "cache");
try {
  if (process.env.UNKERNEL_BUILD_DIR) {
    await cp(process.env.UNKERNEL_BUILD_DIR, directory, { recursive: true });
  } else {
    await promisify(execFile)("npm", ["run", "build:federation"], {
      env: { ...process.env, UNKERNEL_BUILD_DIR: directory },
    });
  }

  const files = await readdir(directory, { recursive: true });
  assert.ok(files.every(file => !file.endsWith(".node")), "Rsbuild output must stay free of native code");
  await promisify(execFile)(process.execPath, ["scripts/build-native.mjs", directory]);
  const native = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".node"));
  assert.ok(native.every(file => file.startsWith(`node/native/${process.platform}-${process.arch}/`)), native.join());
  const bundledKernel = new WebAssembly.Module(await readFile(join(directory, "node/unkernel.wasm")));
  const hasPatch = WebAssembly.Module.customSections(bundledKernel, "unkernel.kernel.smp.kwpatch").length !== 0;
  const cpuLimit = new DataView(WebAssembly.Module.customSections(bundledKernel, "unkernel.smp-cpus")[0]).getUint32(0, true);
  const smpAsset = hasPatch ? "unkernel-smp.wasm.gz" : "unkernel.wasm";
  const browserManifest = JSON.parse(await readFile(join(directory, "web/mf-manifest.json"), "utf8"));
  assert.deepEqual(browserManifest.exposes.map(expose => expose.path).sort(), ["./filesystem", "./machine"]);
  const nodeManifest = JSON.parse(await readFile(join(directory, "node/mf-manifest.json"), "utf8"));
  assert.deepEqual(nodeManifest.exposes.map(expose => expose.path).sort(), ["./filesystem", "./machine", "./run", "./sharedMemory"]);
  await checkSharedFilesystem(directory, { nodeOnly: process.argv.includes("--node-only") });

  const fetched = [];
  const hosting = await serve(directory, { onAsset: path => fetched.push(path) });
  try {
    const runtimeImports = registerHooks({
      resolve(specifier, context, nextResolve) {
        assert.ok(!/^unkernel(?:\/|$)/.test(specifier), "The remote must bundle its SDK");
        return nextResolve(specifier, context);
      },
    });
    try {
      for (const [transport, manifest] of [
        ["disk", pathToFileURL(join(directory, "node/mf-manifest.json"))],
        ["HTTP", new URL("/node/mf-manifest.json", hosting.origin)],
      ]) {
        await assert.rejects(
          bootNodeMachine(manifest, { cluster: {}, cpus: 1, memoryMiB: 128 }),
          error => error.capability === "single-host",
        );
        // The standard runtime API, as an application host would use it.
        const federation = createInstance({ name: `smoke_${transport}`, plugins: [nodeRemotes()],
          remotes: [{ name: "unkernel_remote", entry: manifest.href, type: "script" }] });
        const machine = await federation.loadRemote("unkernel_remote/machine");
        for (const request of [() => machine.boot({ execution: "hardware" }),
          () => machine.run("true", [], { execution: "hardware" })]) {
          await assert.rejects(request(), /use runLinuxImage/);
        }
        assert.equal(machine.join, undefined);
        const capabilities = await machine.capabilities();
        for (const removed of ["coherentPaging", "userfaultfd", "pager", "lz4", "rdma", "metal", "quic"]) {
          assert.equal(capabilities[removed], undefined);
        }
        await assert.rejects(machine.boot({ cpus: 2, memoryMiB: 128, fabric: {} }), error => error.capability === "single-host");
        console.log(`Node ${transport} capabilities: ${Object.entries(capabilities).filter(([, v]) => v?.available).map(([k]) => k).join(", ") || "none"}`);
        // One command on a guest released afterwards, with its placement.
        if (transport === "HTTP" && files.includes("node/unkernel-memory64.wasm") && capabilities.sharedMemory64LimitMiB >= 16384) {
          const result = await machine.run("sh", ["-ec", "nproc; grep MemTotal /proc/meminfo"], { cpus: 2, memoryMiB: 18432 });
          assert.equal(result.exitCode, 0, result.stderr);
          const match = /^2\nMemTotal:\s+(\d+) kB/m.exec(result.stdout);
          assert.ok(match && Number(match[1]) > 16 * 1024 ** 2, result.stdout);
          assert.ok(fetched.includes("/node/unkernel-memory64.wasm"));
        }
        const ran = await machine.run("sh", ["-c", "grep -c processor /proc/cpuinfo"], { cpus: 2, memoryMiB: 128 });
        assert.equal(ran.stdout, "2\n", ran.stderr);
        assert.equal(ran.placement.mode, "local");
        assert.deepEqual(ran.placement.hosts[0].cpus, [0, 1]);
        console.log(`Node ${transport} run(): ${ran.timing.totalMs} ms on ${ran.placement.hosts[0].name}`);
        const vm = await bootNodeMachine(manifest);
        try {
          const result = await vm.exec("uname", ["-sm"]);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stdout, "Linux aarch64\n");
          console.log(`Node ${transport}: ${result.stdout.trim()}`);
        } finally {
          await vm.stop();
        }
      }
    } finally {
      runtimeImports.deregister();
    }
    assert.ok(fetched.includes("/node/mf-manifest.json"));
    assert.ok(fetched.includes("/node/remoteEntry.js"));
    assert.ok(fetched.includes(`/node/${smpAsset}`));

    const wasmMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const memory = new Int32Array(wasmMemory.buffer, 0, 3);
    memory.set([123, 0, 456]);
    const iterations = 25_000;
    const manifests = [
      new URL("/node/mf-manifest.json", hosting.origin).href,
      pathToFileURL(join(directory, "node/mf-manifest.json")).href,
    ];
    const workers = manifests.map(manifest => new Worker(
      new URL("./shared-memory-worker.mjs", import.meta.url),
      { workerData: { buffer: memory.buffer, manifest, iterations } },
    ));
    try {
      await Promise.all(workers.map(async worker => {
        const [code] = await once(worker, "exit");
        assert.equal(code, 0);
      }));
      assert.deepEqual([...memory], [123, 2 * iterations, 456]);
      console.log(`Node shared RAM: two workers made ${memory[1]} atomic updates to one region`);
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }

    if (!process.argv.includes("--node-only")) {
      const client = await serve(directory);
      try {
        const browser = await chromium.launch({
          executablePath: process.env.CHROMIUM_EXECUTABLE,
        });
        try {
          const page = await browser.newPage();
          const diskResponses = [];
          const errors = [];
          page.on("pageerror", error => errors.push(error.message));
          const assertBoot = async () => {
            const rendered = await page.waitForFunction(() => {
              const value = document.querySelector("output").value;
              return value && value !== "Booting…" ? value : false;
            }, null, { timeout: 10_000 });
            assert.equal(await rendered.jsonValue(), "Linux aarch64", errors.join("\n"));
          };
          page.on("response", response => {
            const url = new URL(response.url());
            if (url.pathname.startsWith("/__disk/")) diskResponses.push(response);
          });
          await page.goto(client.origin);
          await page.getByRole("textbox", { name: "HTTP manifest" }).fill(`${hosting.origin}/web/mf-manifest.json`);
          await page.getByRole("button", { name: "Boot HTTP remote" }).click();
          await assertBoot();
          assert.ok(fetched.includes("/web/mf-manifest.json"));
          assert.ok(fetched.includes("/web/remoteEntry.js"));
          const bootAsset = cpuLimit > 1 && await page.evaluate(() => navigator.hardwareConcurrency > 1) ? smpAsset : "unkernel.wasm";
          assert.ok(fetched.includes(`/web/${bootAsset}`));
          console.log("Chromium HTTP: Linux aarch64");

          await page.getByLabel("Local remote directory").setInputFiles(join(directory, "web"));
          await assertBoot();
          for (const asset of ["mf-manifest.json", "remoteEntry.js", bootAsset]) {
            assert.ok(diskResponses.some(response =>
              response.url().endsWith("/" + asset) && response.ok() && response.fromServiceWorker()),
            `Missing disk asset ${asset}. Saw: ${diskResponses.map(response => response.url()).join(", ")}`);
          }
          assert.ok(diskResponses.some(response =>
            new URL(response.url()).pathname.includes("/static/js/async/") && response.fromServiceWorker()));
          assert.deepEqual(errors, []);
          console.log("Chromium disk: Linux aarch64");
        } finally {
          await browser.close();
        }
      } finally {
        await client.close();
      }
    }
  } finally {
    await hosting.close();
  }
} finally {
  await rm(directory, { recursive: true });
}

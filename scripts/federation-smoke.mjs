import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { chromium } from "playwright";
import { createInstance } from "@module-federation/enhanced/runtime";
import { bootNodeMachine, loadNodeRemote, nodeRemotes } from "../federation/node.mjs";
import { serve } from "../federation/serve.mjs";
import { checkSharedFilesystem } from "./filesystem-smoke.mjs";

if (process.argv[2] === "session") await import("./fabric-serve.mjs");

async function checkProvider(federation, machine, manifest) {
  const { serve, planPlacement, validateJob } = await federation.loadRemote("unkernel_remote/provider");
  assert.equal(typeof planPlacement, "function");
  assert.equal(typeof validateJob, "function");
  const token = "federation-smoke-token";
  const peerKey = Buffer.alloc(32, 42).toString("base64");
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await socket[Symbol.asyncDispose]();
  const origin = `http://127.0.0.1:${port}`;
  const secondary = await serve({ remote: manifest, listen: { host: "127.0.0.1", port: 0 },
    token: "secondary-smoke-token", peerKey, trustedPeers: [origin], coordinationPort: 0 });
  const peer = `http://127.0.0.1:${secondary.address.port}`;
  let provider;
  try {
    provider = await serve({ remote: manifest, listen: { host: "127.0.0.1", port },
      token, peerKey, trustedPeers: [peer], coordinationPort: 0 });
    const readAdvert = async (url, bearer = token) => {
      const response = await fetch(`${url}/v1/advert`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const [localAdvert, peerAdvert] = await Promise.all([readAdvert(origin), readAdvert(peer, "secondary-smoke-token")]);
    assert.equal(localAdvert.api, 1);
    assert.deepEqual(localAdvert.trustedPeers, [peer]);
    assert.deepEqual(peerAdvert.trustedPeers, [origin]);
    assert.deepEqual(localAdvert.kernel, peerAdvert.kernel);
    assert.match(localAdvert.kernel.digest, /^sha256:[a-f0-9]{64}$/);
    assert.ok(localAdvert.roles.includes("primary"));
    assert.equal(localAdvert.active, 0);
    assert.equal(peerAdvert.active, 0);
    const client = machine.connect(origin, { token });
    const result = await client.run("sh", ["-c", "grep -c processor /proc/cpuinfo"], { cpus: 2 });
    assert.equal(result.stdout, "2\n", result.stderr);
    assert.equal(result.placement.decision.hosts, 1);
    assert.deepEqual(result.placement.decision.providers, [{ provider: origin, host: localAdvert.host, role: "primary", cpus: 2 }]);
    await assert.rejects(client.run("true", [], { hosts: 2 }), { name: "PeerRequired", status: 400 });

    if (!peerAdvert.roles.includes("secondary")) {
      const spanning = await fetch(`${origin}/v1/runs`, { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "true", hosts: 2, peers: [{ provider: peer }] }) });
      assert.equal(spanning.status, 503);
      const { error } = await spanning.json();
      assert.equal(error.name, "FabricUnavailableError");
      assert.equal(error.capability, "coherentPaging");
      assert.equal((await readAdvert(origin)).active, 0);
      assert.equal((await readAdvert(peer, "secondary-smoke-token")).active, 0);
      console.log("Two-host admission: 503 FabricUnavailableError (coherentPaging); both providers idle");
    }

    const controller = new AbortController();
    await assert.rejects(client.run("sleep", ["60"], {
      cpus: 2,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      onEvent: event => { if (event.type === "exec") controller.abort(); },
    }), { name: "AbortError" });
    const deadline = Date.now() + 15_000;
    let active;
    do {
      ({ active } = await client.capabilities());
      if (active) await delay(25);
    } while (active && Date.now() < deadline);
    assert.equal(active, 0);
  } finally {
    await Promise.all([provider?.close(), secondary.close()]);
  }
}

const directory = await mkdtemp(join(tmpdir(), "unkernel-federation-"));
// A fresh digest cache, so HTTP remotes must download their native artifacts.
process.env.XDG_CACHE_HOME = join(directory, "cache");
try {
  await promisify(execFile)("npm", ["run", "build:federation"], {
    env: { ...process.env, UNKERNEL_BUILD_DIR: directory },
  });

  const files = await readdir(directory, { recursive: true });
  assert.ok(files.every(file => !file.endsWith(".node")), "Rsbuild output must stay free of native code");
  await promisify(execFile)(process.execPath, ["scripts/build-native.mjs", directory]);
  await promisify(execFile)(process.execPath, ["--test", "test/spark-admission.federation.mjs",
    ...(["darwin", "linux"].includes(process.platform) ? ["test/residency-native.federation.mjs", "test/ownership-feedback.federation.mjs"] : [])], {
    env: { ...process.env, UNKERNEL_BUILD_DIR: directory },
  });
  const native = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".node"));
  assert.ok(native.every(file => file.startsWith(`node/native/${process.platform}-${process.arch}/`)), native.join());
  const bundledKernel = new WebAssembly.Module(await readFile(join(directory, "node/unkernel.wasm")));
  const hasPatch = WebAssembly.Module.customSections(bundledKernel, "unkernel.kernel.smp.kwpatch").length !== 0;
  const cpuLimit = new DataView(WebAssembly.Module.customSections(bundledKernel, "unkernel.smp-cpus")[0]).getUint32(0, true);
  const smpAsset = hasPatch ? "unkernel-smp.wasm.gz" : "unkernel.wasm";
  const browserManifest = JSON.parse(await readFile(join(directory, "web/mf-manifest.json"), "utf8"));
  assert.deepEqual(browserManifest.exposes.map(expose => expose.path).sort(), ["./filesystem", "./machine", "./ownershipModel", "./persistentOwnershipModel"]);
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
          /Both hosts need at least one vCPU/,
        );
        // The standard runtime API, as an application host would use it.
        const federation = createInstance({ name: `smoke_${transport}`, plugins: [nodeRemotes()],
          remotes: [{ name: "unkernel_remote", entry: manifest.href, type: "script" }] });
        const machine = await federation.loadRemote("unkernel_remote/machine");
        for (const request of [() => machine.boot({ execution: "hardware" }),
          () => machine.run("true", [], { execution: "hardware" }), () => machine.join({ execution: "hardware" })]) {
          await assert.rejects(request(), /use runLinuxImage/);
        }
        const shape = { cpus: 3, memory: { byteLength: 160 * 1048576 } };
        for (const incompatible of [{ cpus: 2 }, { memoryMiB: 128 }]) {
          await assert.rejects(machine.boot({ restore: shape, ...incompatible, fabric: {} }),
            /saved CPU count and RAM size/);
        }
        const capabilities = await machine.capabilities();
        if (!capabilities.coherentPaging.available) {
          await assert.rejects(machine.boot({ cpus: 2, memoryMiB: 128, fabric: { transport: { kind: "unix", directory: directory } } }),
            error => error.name === "FabricUnavailableError" && error.capability === "coherentPaging");
        }
        if (process.platform === "darwin") {
          assert.equal(capabilities.metal.available, true, capabilities.metal.reason);
          const { openMetalCodec } = await federation.loadRemote("unkernel_remote/memory");
          const codec = await openMetalCodec();
          const page = Buffer.alloc(65536, 0x52);
          assert.deepEqual(codec.decode(codec.encode(page), page.length), page);
        }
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
        await checkProvider(federation, machine, manifest);
        console.log(`Node ${transport} providers: adverts, 2 CPUs on one host, explicit peer admission, cancelled job released its slot`);
        const { createOwnershipModel } = await loadNodeRemote(manifest, "ownershipModel");
        const model = await createOwnershipModel({ device: null });
        try {
          const observation = { page: 17, score: 3, wrote: true };
          assert.equal((await model.train([observation]))[0], 0.5);
          assert.ok((await model.predict([observation]))[0] > 0.5);
        } finally { await model.dispose(); }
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
    assert.ok(fetched.includes("/node/native/manifest.json"));
    if (process.platform === "darwin") assert.ok(fetched.includes("/node/native/darwin-arm64/metal-codec.node"));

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
          const resumed = await page.evaluate(async entry => {
            const container = await import(entry);
            const factory = await container.get("./persistentOwnershipModel");
            const { openBrowserOwnershipModel } = factory();
            const event = { page: 9, score: 2, wrote: true };
            const first = await openBrowserOwnershipModel("smoke", { device: null });
            try { await first.train([event]); } finally { await first.dispose(); }
            const second = await openBrowserOwnershipModel("smoke", { device: null });
            try { return (await second.predict([event]))[0]; } finally { await second.dispose(); }
          }, new URL("/web/remoteEntry.js", hosting.origin).href);
          assert.ok(resumed > 0.5, "Browser remote lost its trained weights");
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

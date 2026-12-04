import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, appendFileSync, openSync, closeSync } from "node:fs";
import https from "node:https";
import { loadavg, release } from "node:os";
import { promisify } from "node:util";
import { runIndependent } from "../../federation/fabric/batch.mjs";

const exec = promisify(execFile);
const cfg = JSON.parse(readFileSync(process.argv[3], "utf8"));
const token = readFileSync(cfg.tokenFile, "utf8").trim();
const jobsPerKind = cfg.jobsPerKind ?? 4;
assert.ok(Number.isInteger(jobsPerKind) && jobsPerKind >= 1 && jobsPerKind <= 8);
const jobs = Array.from({ length: jobsPerKind }, (_, i) => ["rust-" + (i + 1), "t3-" + (i + 1)]).flat();
const auth = { authorization: "Bearer " + token };
function hostSample() {
  return {
    load: loadavg(),
    linux: release(),
    cpu: readFileSync("/proc/stat", "utf8").split("\n")[0].split(/\s+/).slice(1).map(Number),
    availableKiB: Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]),
  };
}
if (process.argv[2] === "serve") {
  assert.match(cfg.container, /^[a-f0-9]{64}$/);
  const { stdout } = await exec("docker", ["inspect", cfg.container]);
  const image = JSON.parse(stdout)[0];
  assert.equal(image.State.Running, true);
  assert.equal(image.HostConfig.NetworkMode, "none");
  assert.equal(image.HostConfig.ReadonlyRootfs, true);
  assert.ok(image.Config.User !== "" && !image.Config.User.startsWith("0:"));
  const cgroup =
    "/sys/fs/cgroup" +
    readFileSync("/proc/" + image.State.Pid + "/cgroup", "utf8")
      .trim()
      .split("::")
      .at(-1);
  function resource() {
    const memoryStat = readFileSync(cgroup + "/memory.stat", "utf8");
    return {
      anonBytes: Number(/^anon (\d+)$/m.exec(memoryStat)[1]),
      shmemBytes: Number(/^shmem (\d+)$/m.exec(memoryStat)[1]),
      cpuUseUs: Number(/usage_usec (\d+)/.exec(readFileSync(cgroup + "/cpu.stat", "utf8"))[1]),
      memoryBytes: Number(readFileSync(cgroup + "/memory.current", "utf8")),
      pressure: Object.fromEntries(
        ["cpu", "memory", "io"].map((key) => [
          key,
          Number(/some .*total=(\d+)/.exec(readFileSync(cgroup + "/" + key + ".pressure", "utf8"))[1]),
        ]),
      ),
    };
  }
  let active = 0;
  const running = new Set();
  const server = https.createServer(
    { key: readFileSync(cfg.key), cert: readFileSync(cfg.cert) },
    async (req, res) => {
      function reply(status, data) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      }
      if (req.headers.authorization !== auth.authorization) return reply(403, { error: "authorization" });
      if (req.method === "GET" && req.url === "/offer")
        return reply(200, {
          active,
          freeCores: 20 - active * 5,
          limits: { concurrency: 4, oneHostCpus: 20, maxMemoryMiB: 40960 },
          host: cfg.name,
          image: image.Image,
          ...hostSample(),
          ...resource(),
        });
      const match = /^\/work\/(rust-[1-8]|t3-[1-8])\/(cold|warm|clean)$/.exec(req.url);
      if (req.method !== "POST" || !match) return reply(404, { error: "unknown job" });
      const [, id, phase] = match;
      if (active >= 4 || running.has(id)) return reply(429, { error: "busy" });
      active++;
      running.add(id);
      try {
        const start = Date.now();
        const { stdout } = await exec(
          "docker",
          ["exec", cfg.container, "node", "/worktree-job.mjs", id.split("-")[0], id, phase],
          { timeout: 15 * 60_000, maxBuffer: 1024 * 1024 },
        );
        reply(200, { host: cfg.name, job: JSON.parse(stdout), ms: Date.now() - start });
      } catch (e) {
        reply(500, { error: String(e.stderr || e.message).slice(-1800) });
      } finally {
        active--;
        running.delete(id);
      }
    },
  );
  server.listen(cfg.port, cfg.bind, () => console.log("READY", cfg.name));
} else {
  assert.equal(process.argv[2], "measure");
  const agent = new https.Agent({ ca: cfg.certs.map((path) => readFileSync(path)), keepAlive: true });
  function request(url, method = "GET") {
    return new Promise((resolve, reject) => {
      const req = https.request(url, { agent, method, headers: auth }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (s) => (text += s));
        res.on("error", reject);
        res.on("end", () => {
          try {
            const parsed = JSON.parse(text);
            if (res.statusCode !== 200) throw new Error(JSON.stringify(parsed));
            resolve(parsed);
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", reject);
      req.end();
    });
  }
  const providers = cfg.urls.map((url) => ({
    url,
    capabilities: () => request(url + "/offer"),
    run: async (id, [phase]) => {
      const issued = Date.now();
      const result = await request(url + "/work/" + id + "/" + phase, "POST");
      return { ...result, issued, finished: Date.now() };
    },
  }));
  function tasks(ids, phase) {
    return ids.map((id) => ({ command: id, args: [phase], options: { cpus: 5, hosts: 1 } }));
  }
  function checked(rows) {
    return rows.map((r) => {
      if (r.status !== "fulfilled") throw r.reason;
      return r.value;
    });
  }
  const hashes = new Map();
  const sequence = cfg.sequence ?? ["one", "two", "two", "one", "one", "two"];
  const fd = openSync(cfg.output, "wx");
  closeSync(fd);
  for (const mode of sequence) {
    const peers = providers.slice(0, mode === "one" ? 1 : 2);
    const before = await Promise.all(peers.map((p) => p.capabilities()));
    const samples = [];
    let polling = false;
    const poll = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        samples.push(
          await Promise.all(
            peers.map(async (p) => {
              const { host, anonBytes, shmemBytes, memoryBytes, cpuUseUs, active } = await p.capabilities();
              return { t: Date.now(), host, anonBytes, shmemBytes, memoryBytes, cpuUseUs, active };
            }),
          ),
        );
      } catch {
      } finally {
        polling = false;
      }
    }, 3000);
    poll.unref();
    const start = performance.now(),
      cold = checked(await runIndependent(peers, tasks(jobs, "cold")));
    const coldMs = Math.round(performance.now() - start);
    const afterCold = await Promise.all(peers.map((p) => p.capabilities()));
    const groups = peers.map((p, i) => cold.filter((r) => r.host === before[i].host).map((r) => r.job.id));
    const warmStart = performance.now();
    const warm = (
      await Promise.all(
        peers.map(async (p, i) => checked(await runIndependent([p], tasks(groups[i], "warm")))),
      )
    ).flat();
    const warmMs = Math.round(performance.now() - warmStart);
    assert.equal(cold.length, jobs.length);
    assert.equal(warm.length, jobs.length);
    for (const phase of [cold, warm])
      for (const r of phase) {
        if (r.job.kind !== "rust") continue;
        const key = r.job.id + ":" + r.job.phase,
          h = r.job.sha256;
        if (hashes.has(key)) assert.equal(h, hashes.get(key), key);
        else hashes.set(key, h);
      }
    const after = await Promise.all(peers.map((p) => p.capabilities()));
    clearInterval(poll);
    const row = {
      mode,
      samples,
      coldMs,
      warmMs,
      totalMs: Math.round(performance.now() - start),
      before,
      afterCold,
      after,
      cold,
      warm,
    };
    appendFileSync(cfg.output, JSON.stringify(row) + "\n");
    console.log("VERIFIED", mode, coldMs, warmMs);
    await Promise.all(
      peers.map(async (p, i) => checked(await runIndependent([p], tasks(groups[i], "clean")))),
    );
  }
  agent.destroy();
}

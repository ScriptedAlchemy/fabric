import { expect, test, type TestContext } from "@rstest/core";
import { dashboardPage } from "../../../packages/cli/src/dashboard-page.ts";
import { skipReason } from "../capability-test.ts";

declare const __FABRIC_RSTEST_BROWSER_SKIP__: string | false;
const reason = __FABRIC_RSTEST_BROWSER_SKIP__;
const browser = test.skipIf(Boolean(reason));

const alpha = {
  name: "alpha", id: "machine-a", state: "ready", platform: "linux", architecture: "arm64", backends: ["wasm"],
  unavailable: [{ kind: "native-vm", why: "KVM unavailable", fix: "Check permissions" }], workspaces: ["source"],
  cores: 4, freeCores: 5, hostCpuPercent: 37, slots: 3, freeSlots: 2, freeMemoryMiB: 512, maxGuestMemoryMiB: 2048, sampledAt: 1,
};
/** The status reply for machines that each run on their own host. */
const status = <M extends { id: string }, E extends object = {}>(name: string | null, machines: M[], extra?: E) =>
  ({ name, machines, hosts: machines.map(m => ({ host: m.id, providers: [m.id] })), ...extra as E });
const fleet = status("studio", [alpha, { name: "beta", id: "machine-b", state: "unreachable", why: "Offline", fix: "Check the service" }]);
const build = { id: "a", program: "build", placement: alpha.id, mode: "fleet", started: 1, state: "running", reason: "Pinned" };
const done = { id: "b", program: "test", placement: "beta", started: 2, finished: 9, state: "succeeded", reason: "Scheduled" };

async function dashboard({ onTestFinished }: TestContext, replies: Record<string, unknown>) {
  const { page } = await import("@rstest/browser");
  const frame = document.createElement("iframe");
  frame.title = "Fabric dashboard";
  frame.width = "1200";
  frame.height = "850";
  onTestFinished(() => frame.remove());
  const requests: string[] = [];
  Object.assign(frame, {
    async request(path: string, init?: { signal?: AbortSignal }) {
      requests.push(path);
      const value = await replies[path];
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (value instanceof Error) return Response.json({ error: value.message }, { status: 502 });
      if (value && typeof value === "object" && typeof (value as { json?: unknown }).json === "function") return value as Response;
      if (path.startsWith("/logs/") && (typeof value === "string" || value instanceof Uint8Array)) {
        return new Response(typeof value === "string" ? value : Uint8Array.from(value), {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return Response.json(value);
    },
  });
  frame.srcdoc = dashboardPage.replace("<script>", `<script>
    document.getElementById("auto").checked = false
    window.fetch = (path, init) => frameElement.request(path, init)
  </script><script>`);
  const loaded = new Promise<void>(resolve => frame.addEventListener("load", () => resolve(), { once: true }));
  document.body.append(frame);
  await loaded;
  await expect.element(page.getByTitle("Fabric dashboard")).toBeVisible();
  const find = (id: string) => frame.contentDocument!.getElementById(id)!;
  const ready = () => expect.poll(() => {
    const refresh = find("refresh") as HTMLButtonElement | null;
    const state = find("time")?.textContent ?? "";
    return refresh?.disabled === false && state !== "Connecting…" && state !== "Refreshing…";
  }).toBe(true);
  await ready();
  async function refresh() {
    find("refresh").click();
    await ready();
  }
  async function togglePeer() {
    const checkbox = find("peer-enabled") as HTMLInputElement;
    checkbox.click();
    await expect.poll(() => requests.filter(path => path === "/activity").length).toBeGreaterThan(0);
  }
  function filter(query: string) {
    (find("filter") as HTMLInputElement).value = query;
    find("filter").dispatchEvent(new Event("input"));
  }
  return { find, frame, requests, refresh, filter, togglePeer };
}

browser("the dashboard guides a new home through a private guest run and distinguishes reservations from offers", skipReason(reason), async t => {
  const replies: Record<string, unknown> = {
    "/machines": status(null, [], { message: "No running provider. Check fabric service status." }),
    "/jobs": [],
  };
  const { find, requests, refresh } = await dashboard(t, replies);
  expect(find("setup").hidden).toBe(false);
  expect(find("setup").textContent).toContain("fabric service status");
  expect(find("setup").textContent).toContain("fabric init");
  expect(find("setup").textContent).toContain("fabric add HOST");
  expect(find("example").textContent).toBe("fabric run --no-project uname -sm");
  expect(requests.sort()).toEqual(["/jobs", "/machines"]);

  replies["/machines"] = fleet;
  await refresh();
  expect(find("setup").hidden).toBe(true);
  expect(find("example").textContent).toBe("fabric run --preset fleet --no-project uname -sm");
  expect(find("summary").textContent).toContain("1 of 2 ready");
  expect(find("cores").textContent).toBe("5");
  expect(find("memory").textContent).toBe("512 MiB");
  find("add").click();
  expect(find("guide").innerText).toContain("fabric discover");
  find("add").click();
  expect(find("guide").hidden).toBe(true);
  expect(find("machines").textContent).toContain("1 / 3 slots reserved");
  const cpu = find("machines").querySelector<HTMLElement>(".load")!;
  expect(cpu.innerText).toContain("37%");
  expect(cpu.getBoundingClientRect().width).toBeGreaterThan(40);
  expect(cpu.querySelector("meter")!.value).toBe(37);
  expect(find("machines").innerText).toContain("max 4 per guest");
  expect(find("machines").innerText).toContain("max 2 GiB per guest");
  expect(find("machines").textContent).not.toContain("CPUs reserved");
  expect(find("machines").textContent).toContain("512 MiB");
  expect(find("machines").textContent).toContain("Check the service");
  const summary = find("machines").querySelector("summary")!;
  summary.focus();
  summary.click();
  expect(find("machines").innerText).toContain("Check permissions");
  expect(find("machines").innerText).toContain("source");
  expect(find("machines").innerText).toContain("Per-guest limits");
  expect(find("machines").innerText).toContain("fabric run --on alpha --no-project uname -sm");
  replies["/machines"] = status(fleet.name, [{ ...alpha, freeCores: 0, freeSlots: 0 }]);
  await refresh();
  expect(find("machines").querySelector("details")!.open).toBe(true);
  expect(find("machines").querySelector(".slots meter")!.getAttribute("value")).toBe("3");
  expect(find("cores").textContent).toBe("0");
  expect(find("machines").textContent).not.toContain("CPUs reserved");
  replies["/machines"] = status(fleet.name, [fleet.machines[1]!]);
  await refresh();
  expect(find("cores").textContent).toBe("Unknown");
  expect(find("memory").textContent).toBe("Unknown");
  expect(find("reserved").textContent).toBe("Unknown");
});

browser("a machine enrolled twice shows once with both names and counts its larger offer", skipReason(reason), async t => {
  const lan = { ...alpha, name: "mac-lan", id: "mac-lan-id", freeCores: 8, freeSlots: 3, freeMemoryMiB: 4096 };
  const submit = { ...alpha, name: "mac-submit", id: "mac-submit-id", freeCores: 12, freeSlots: 3, freeMemoryMiB: 8192 };
  const machines = [lan, submit, alpha];
  const hosts = [{ host: "studio", providers: [submit.id, lan.id] }, { host: alpha.id, providers: [alpha.id] }];
  const { find } = await dashboard(t, { "/machines": { name: null, machines, hosts }, "/jobs": [] });
  expect(find("ready").innerText).toContain("2 of 2 ready");
  expect(find("cores").textContent).toBe(String(submit.freeCores + alpha.freeCores));
  expect(find("reserved").textContent).toBe("1 / 6");
  const rows = find("machines").querySelectorAll("details");
  expect(rows.length).toBe(2);
  expect(rows[0]!.querySelector("summary")!.innerText).toContain("mac-submit + mac-lan");
  expect(rows[0]!.dataset.id).toBe(submit.id);
  rows[0]!.querySelector("summary")!.click();
  expect(rows[0]!.innerText).toContain("Same machine, counted once · also enrolled as mac-lan");
  expect(rows[0]!.innerText).toContain(lan.id);
});

browser("the fleet omits enrollment names and distinguishes a withdrawn offer from a busy host", skipReason(reason), async t => {
  const quiet = { ...alpha, name: "paused", id: "paused", freeSlots: 0, backends: [],
    unavailable: [{ kind: "wasm", why: "Maintenance" }], hostCpuPercent: undefined };
  const replies = {
    "/machines": status("private enrollment", [quiet,
      { ...alpha, hostCpuPercent: 0, freeGuestBudgetMiB: 1024, nativeAdmissionRefusal: "Work disk full" }], { message: "Partial discovery" }),
    "/jobs": [],
  };
  const { frame, find, refresh } = await dashboard(t, replies);
  const doc = frame.contentDocument!;
  expect(doc.body.innerText).not.toContain("private enrollment");
  expect(find("discovery").innerText).toContain("Partial discovery");
  expect(find("ready").innerText).toContain("1 of 2 ready");
  expect(find("reserved").textContent).toBe("1 / 3");
  expect(find("memory").textContent).toBe("512 MiB");
  const rows = find("machines").querySelectorAll("summary");
  expect(rows[0]!.innerText).toContain("Maintenance");
  expect(rows[0]!.querySelector(".slots")).toBeNull();
  expect(rows[0]!.querySelector(".load meter")).toBeNull();
  expect(rows[1]!.innerText).toContain("0%");
  expect(rows[1]!.innerText).toContain("Native blocked");
  rows[1]!.click();
  expect(find("machines").innerText).toContain("Host memory headroom");
  find("machines").querySelector("button")!.focus();
  replies["/machines"].message = "";
  await refresh();
  expect(doc.activeElement).toBe(find("machines").querySelector("button"));
  expect(find("discovery").hidden).toBe(true);
  for (const width of ["980", "768", "360"]) {
    frame.width = width;
    expect(doc.documentElement.scrollWidth).toBe(doc.documentElement.clientWidth);
  }
});

browser("active jobs surface above recent completions without displacing a pinned job", skipReason(reason), async t => {
  const replies: Record<string, unknown> = {
    "/machines": fleet, "/jobs": [done, build], "/logs/a": "building", "/logs/b": "finished",
  };
  const { find, refresh } = await dashboard(t, replies);
  expect(find("program").innerText).toBe("build");
  expect(find("jobs").firstElementChild!.textContent).toContain("Fleet");
  expect(find("jobs").firstElementChild!.textContent).toContain("Running");
  find("jobs").querySelectorAll("button")[1]!.click();
  await refresh();
  expect(find("program").innerText).toBe("test");
  find("activity").click();
  expect(find("jobs").children).toHaveLength(1);
  expect(find("program").innerText).toBe("build");
  replies["/jobs"] = new Error("History offline");
  await refresh();
  expect(find("job-error").innerText).toContain("snapshot");
  replies["/jobs"] = [done];
  await refresh();
  expect(find("job-error").textContent).toBe("");
  expect(find("activity").hidden).toBe(true);
  expect(find("no-match").hidden).toBe(false);
});

browser("failed jobs show the exit, reason, resources and clipped output safely, with on-demand storage", skipReason(reason), async t => {
  const replies = {
    "/machines": fleet,
    "/jobs": [{ ...build, state: "failed", finished: 5, exitCode: 7, problem: "missing file", clipped: true,
      requested: { cpus: 2, memoryMiB: 256 }, resources: [{ provider: "alpha", cpus: 2, memoryMiB: 240 }],
      receipt: { kind: "guest", backend: { kind: "wasm" }, fallback: { from: "native-vm", why: "No device" },
        timings: { queuedMs: 4, bootMs: 20, execMs: 28, stopMs: 2 }, undelivered: { stdout: 0, stderr: 70 },
        filesystem: { readBytes: 2048, writeBytes: 512 } } }, done],
    "/logs/a": "<em>failure</em>",
    "/logs/b": "ok",
    "/storage": { home: "/tmp/fabric", total: 2048, available: 0, images: [{ pinned: true }], policy: { budgetMiB: 4096, days: 7 },
      usage: [{ name: "roots", owner: "image cache", bytes: 2048 }] },
  };
  const { find, frame, refresh, requests, filter } = await dashboard(t, replies);
  await expect.poll(() => find("output").textContent).toBe("<em>failure</em>");
  expect(find("detail").querySelector("em")).toBeNull();
  expect(find("problem").textContent).toContain("missing file");
  expect(find("outcome").textContent).toContain("Exit 7");
  expect(find("facts").textContent).toContain("alpha");
  expect(find("facts").textContent).toContain("256 MiB");
  expect(find("facts").textContent).toContain("240 MiB");
  expect(find("facts").textContent).toContain("Run 28 ms");
  expect(find("facts").textContent).toContain("Filesystem");
  expect(find("facts").textContent).toContain("Read 2 KiB · Write 512 B");
  expect(find("notice").textContent).toContain("No device");
  expect(find("notice").textContent).toContain("stderr 70 B");
  expect(find("clipped").hidden).toBe(false);
  const output = find("output");
  find("raw").querySelector("summary")!.click();
  await refresh();
  expect(find("output")).toBe(output);
  expect((find("raw") as HTMLDetailsElement).open).toBe(true);
  expect(requests.filter(path => path.startsWith("/logs/"))).toEqual(["/logs/a"]);
  expect(requests).not.toContain("/storage");
  find("usage").click();
  await expect.poll(() => find("storage").textContent).toContain("image cache");
  expect(find("storage").textContent).toContain("0 B free on disk");
  expect(find("storage").textContent).toContain("1 leased or shared");
  expect(find("storage").textContent).toContain("fabric clean --dry-run");
  frame.width = "360";
  const doc = frame.contentDocument!;
  expect(doc.documentElement.scrollWidth).toBe(doc.documentElement.clientWidth);
  filter("beta");
  expect(find("jobs").querySelectorAll("button")).toHaveLength(1);
  await expect.poll(() => find("output").textContent).toBe("ok");
  expect(find("detail").textContent).toContain("Scheduled");
  expect(find("clipped").hidden).toBe(true);
  expect((find("raw") as HTMLDetailsElement).open).toBe(false);
  filter("missing provider");
  expect(find("detail").hidden).toBe(true);
  expect(find("no-match").hidden).toBe(false);
  find("reset").click();
  expect(find("jobs").querySelectorAll("button")).toHaveLength(2);
});

browser("storage marks undercounts, names unreadable paths and clears the warning after recovery", skipReason(reason), async t => {
  const path = "/tmp/fabric/environments/<private>";
  const storage = {
    home: "/tmp/fabric", total: 2048, images: [], policy: { budgetMiB: 4096, days: 7 },
    usage: [{ name: "environments", owner: "environments", bytes: 2048, incomplete: true }],
    incomplete: true, unreadablePaths: [path],
  };
  const { find } = await dashboard(t, { "/machines": fleet, "/jobs": [done], "/logs/b": "", "/storage": storage });
  const panel = find("storage");
  const usage = find("usage") as HTMLButtonElement;
  usage.click();
  await expect.poll(() => usage.disabled).toBe(false);
  expect(panel.textContent).toMatch(/incomplete/i);
  expect(panel.textContent).toContain(path);
  expect(panel.querySelector("private")).toBeNull();
  storage.incomplete = storage.usage[0]!.incomplete = false;
  storage.unreadablePaths = [];
  usage.click();
  await expect.poll(() => usage.disabled).toBe(false);
  expect(panel.textContent).not.toMatch(/incomplete/i);
  expect(panel.textContent).not.toContain(path);
  expect(panel.textContent).toContain("environments");
});

browser("active logs advance through completion, stale reads are labelled and expired queues need attention", skipReason(reason), async t => {
  const replies: Record<string, unknown> = { "/machines": fleet, "/jobs": [build, done], "/logs/a": "", "/logs/b": "ok" };
  const { find, refresh, filter } = await dashboard(t, replies);
  await expect.poll(() => find("output").textContent).toBe("Waiting for output…");
  filter("alpha");
  expect(find("jobs").querySelectorAll("button")).toHaveLength(1);
  expect(find("count").textContent).toContain("1 active");
  replies["/machines"] = new Error("No connection");
  replies["/logs/a"] = Uint8Array.of(0x41, 0, 0xff, 0xe2, 0x82);
  await refresh();
  expect(find("machine-error").textContent).toContain("No connection");
  expect(find("machine-error").textContent).toContain("snapshot");
  await expect.poll(() => find("output").textContent).toBe("Binary output (base64)\nQQD/4oI=");
  replies["/machines"] = fleet;
  replies["/jobs"] = [{ ...build, placement: "alpha", finished: 90, state: "queued", problem: "No capacity" }, done];
  replies["/logs/a"] = "\uFEFFfinal ✓";
  await refresh();
  expect(find("machine-error").textContent).toBe("");
  expect(find("outcome").textContent).toBe("Queue expired");
  expect(find("notice").textContent).toContain("--deadline");
  expect(find("count").textContent).toContain("0 active");
  await expect.poll(() => find("output").textContent).toBe("\uFEFFfinal ✓");
  filter("");
  const state = find("state") as HTMLSelectElement;
  state.value = "issues";
  state.dispatchEvent(new Event("change"));
  expect(find("jobs").querySelectorAll("button")).toHaveLength(1);
  expect(find("jobs").textContent).toContain("Queue expired");
});

browser("a log read failure leaves the job visible and can recover on refresh", skipReason(reason), async t => {
  const replies: Record<string, unknown> = {
    "/machines": fleet, "/jobs": [{ ...build, state: "admitted" }], "/logs/a": new Error("History unavailable"),
  };
  const { find, refresh } = await dashboard(t, replies);
  await expect.poll(() => find("log-error").textContent).toContain("History unavailable");
  expect(find("facts").innerText).toContain("Waiting for the guest to boot");
  replies["/logs/a"] = "recovered";
  replies["/jobs"] = [build];
  await refresh();
  await expect.poll(() => find("output").textContent).toBe("recovered");
  expect(find("log-error").textContent).toBe("");
  expect(find("outcome").textContent).toBe("Running");
});

browser("a late log response cannot replace a selected Span's output or process counts", skipReason(reason), async t => {
  const late = Promise.withResolvers<string>();
  const replies = {
    "/machines": fleet, "/logs/a": late.promise, "/logs/b": "span output",
    "/jobs": [build, { ...done, mode: "span", placement: "alpha, beta", requested: { cpus: 1, memoryMiB: 512 },
      distribution: { providers: 2, usedProviders: 1, originProcesses: 1, remoteProcesses: 0, successfulRemoteProcesses: 0 },
      highlights: ["Used 1 of 2 providers · 2 online vCPUs", "Direct output: 0 bytes"],
      resources: [{ provider: "alpha", processes: 1, cpuMs: 34, maxRssKiB: 2048 }, { provider: "beta", processes: 0, cpuMs: 0 }],
      receipt: { kind: "span", members: [{ provider: { name: "beta" }, processes: 0, warning: "No remote work" }] } }],
  };
  const { find, refresh, filter } = await dashboard(t, replies);
  expect(find("jobs").querySelectorAll("button")[1]!.innerText).toContain("Span");
  filter("distributed");
  expect(find("jobs").children).toHaveLength(1);
  expect(find("facts").textContent).toContain("Span · distributed execution");
  expect(find("facts").textContent).toContain("Requested per guest");
  expect(find("facts").textContent).toContain("1 of 2 machines ran processes");
  find("jobs").querySelector("button")!.click();
  filter("");
  await expect.poll(() => find("output").textContent).toBe("span output");
  late.resolve("old output");
  await refresh();
  expect(find("output").textContent).toBe("span output");
  expect(find("facts").textContent).toContain("34 ms CPU time");
  expect(find("facts").textContent).toContain("0 processes");
  expect(find("facts").textContent).toContain("2 MiB peak RSS");
  expect(find("facts").innerText).toContain("2 online vCPUs\nDirect output: 0 bytes");
  expect(find("notice").textContent).toContain("No remote work");
});

browser("storage distinguishes partial rows at 360px and withdraws figures when recalculation fails", skipReason(reason), async t => {
  const path = "/tmp/fabric/environments/" + "long-directory-name".repeat(24);
  const storage = {
    home: "/tmp/fabric", total: 4096, available: 8192, images: [], policy: { budgetMiB: 4096, days: 7 },
    incomplete: true, unreadablePaths: [path], reclaimable: 0, protectedBytes: 4096,
    usage: [{ name: "environments", owner: "environments and snapshots", bytes: 3072, incomplete: true },
      { name: "jobs.sqlite", owner: "history", bytes: 1024, incomplete: false }],
  };
  const replies: Record<string, unknown> = { "/machines": fleet, "/jobs": [], "/storage": storage };
  const { find, frame } = await dashboard(t, replies);
  frame.width = "360";
  const panel = find("storage");
  async function calculate() {
    const button = find("usage") as HTMLButtonElement;
    button.click();
    await expect.poll(() => button.disabled).toBe(false);
  }
  await calculate();
  expect(panel.innerText).toContain("4 KiB counted in this home");
  expect(panel.innerText).toContain("environments and snapshots · incomplete");
  expect(panel.innerText).toContain("3 KiB counted");
  expect(panel.innerText).toContain("history");
  expect(panel.innerText).not.toContain("1 KiB counted");
  expect(panel.innerText).toContain("0 B reclaimable under the cache policy");
  expect(panel.innerText).toContain("4 KiB protected from cache cleanup");
  expect(panel.textContent).toContain(path);
  const doc = frame.contentDocument!;
  expect(doc.documentElement.scrollWidth).toBe(doc.documentElement.clientWidth);

  replies["/storage"] = new Error("Inventory unavailable");
  await calculate();
  expect(find("disk-error").innerText).toContain("Inventory unavailable");
  expect(panel.innerText).toBe("");

  replies["/storage"] = { ...storage, total: 0, usage: [], incomplete: false, unreadablePaths: [], protectedBytes: 0 };
  await calculate();
  expect(find("disk-error").innerText).toBe("");
  expect(panel.innerText).toContain("0 B in this home");
});

browser("peer activity stays opt-in, separates from local jobs and clears on failure or disconnect", skipReason(reason), async t => {
  const lateJson = Promise.withResolvers<unknown>();
  const lateResponse = { ok: true, status: 200, json: () => lateJson.promise };
  const replies: Record<string, unknown> = {
    "/machines": fleet,
    "/jobs": [build],
    "/activity": [
      { source: "machine-b", state: "current", observedAt: 2, activity: {
        at: 2, history: "present", active: 2,
        jobs: [{ id: "12345678-1234-4123-8234-1234567890ab", state: "running", ageMs: 1234, providers: ["machine-a"] }],
      } },
      { source: "machine-a", state: "unavailable", why: "<img src=x onerror=window.__peerXss=true> Could not reach the provider" },
      { source: "machine-c", state: "unshared" },
    ],
  };
  const { find, frame, requests, refresh, togglePeer } = await dashboard(t, replies);
  expect(requests).not.toContain("/activity");
  expect(find("peer-activity").textContent).toContain("Peer activity is off");
  expect(find("jobs").textContent).toContain("build");
  expect(find("peer-activity").querySelectorAll("button")).toHaveLength(0);

  await togglePeer();
  await expect.poll(() => find("peer-activity").textContent).toContain("beta");
  expect(find("peer-activity").textContent).toContain("alpha");
  expect(find("peer-activity").textContent).toContain("12345678");
  expect(find("peer-activity").textContent).toContain("Could not reach the provider");
  expect(find("peer-activity").querySelector("img")).toBeNull();
  expect((frame.contentWindow as Window & { __peerXss?: boolean }).__peerXss).toBeUndefined();
  expect(find("peer-activity").textContent).toContain("Not sharing job summaries");
  expect(find("jobs").textContent).toContain("build");
  expect(requests.filter(path => path.startsWith("/logs/"))).toHaveLength(1);

  replies["/activity"] = new Error("offline");
  await refresh();
  await expect.poll(() => find("peer-error").textContent).toContain("offline");
  expect(find("peer-activity").textContent).not.toContain("12345678");
  expect(find("peer-activity").textContent).toContain("No authorized peer activity");

  replies["/activity"] = [];
  await refresh();
  await expect.poll(() => find("peer-error").textContent).toBe("");
  expect(find("peer-activity").textContent).toContain("No authorized peer activity");
  expect(find("peer-activity").textContent).not.toContain("12345678");

  replies["/activity"] = Promise.resolve(lateResponse);
  void refresh();
  await expect.poll(() => requests.filter(path => path === "/activity").length).toBeGreaterThan(1);
  replies["/activity"] = [{ source: "machine-b", state: "unavailable", why: "disconnected" }];
  await refresh();
  lateJson.resolve([{ source: "machine-b", state: "current", observedAt: 3, activity: {
    at: 3, history: "present", active: 1,
    jobs: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", state: "running", ageMs: 1, providers: [] }],
  } }]);
  await expect.poll(() => find("peer-activity").textContent).toContain("disconnected");
  expect(find("peer-activity").textContent).not.toContain("aaaaaaaa");
});

browser("denied peer refresh turns the opt-in off and removes shared rows", skipReason(reason), async t => {
  const replies: Record<string, unknown> = {
    "/machines": fleet,
    "/jobs": [],
    "/activity": [{ source: "machine-b", state: "current", observedAt: 1, activity: {
      at: 1, history: "present", active: 1,
      jobs: [{ id: "12345678-1234-4123-8234-1234567890ab", state: "running", ageMs: 1, providers: [] }],
    } }],
  };
  const { find, togglePeer } = await dashboard(t, replies);
  await togglePeer();
  await expect.poll(() => find("peer-activity").textContent).toContain("12345678");
  replies["/activity"] = Response.json({ error: "Peer activity is unavailable." }, { status: 401 });
  find("refresh").click();
  await expect.poll(() => (find("refresh") as HTMLButtonElement).disabled).toBe(false);
  await expect.poll(() => (find("peer-enabled") as HTMLInputElement).checked).toBe(false);
  expect(find("peer-activity").textContent).toContain("Peer activity is off");
  expect(find("peer-activity").textContent).not.toContain("12345678");
});

import { loadBrowserRemote } from "./browser.ts";

interface BrowserMachine {
  run(command: string, args: readonly string[], options: {
    cpus: number;
    memoryMiB: number;
    kernel: Uint8Array;
    signal: AbortSignal;
  }): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    timing: { totalMs: number };
  }>;
}

/** What fabric open answers about the machine that served this page. */
type FabricView =
  | { available: false; reason: string }
  | {
    available: true;
    fabricName: string;
    providers: { name: string; state: string; id: string }[];
    workspaces: { path: string; owner?: string; why?: string }[];
  };

type FabricRun =
  | { status: "done" | "killed"; exitCode?: number; signal?: string; stdout: string; stderr: string; receipt: { provider: { name: string }; backend: { kind: string } } }
  | { status: string; message: string };

export function mountGuestCommand() {
  const ui = document.querySelector<HTMLElement>("#guest-command");
  const form = ui?.querySelector("form");
  const fields = form?.querySelector("fieldset");
  const target = form?.querySelector("select");
  const script = form?.querySelector("textarea");
  const status = ui?.querySelector<HTMLElement>('[role="status"]');
  const fabricStatus = ui?.querySelector<HTMLElement>("#fabric-status");
  const providerList = ui?.querySelector<HTMLUListElement>('ul[aria-label="Providers"]');
  const result = ui?.querySelector<HTMLElement>('section[aria-label="Command result"]');
  const stdout = result?.querySelector('[aria-labelledby="guest-stdout"]');
  const stderr = result?.querySelector('[aria-labelledby="guest-stderr"]');
  const receipt = result?.querySelector('[aria-labelledby="guest-receipt"]');
  if (!ui || !form || !fields || !target || !script || !status || !fabricStatus || !providerList || !result || !stdout || !stderr || !receipt) {
    throw new Error("The browser guest form is missing");
  }
  const show = (state: string, message: string) => {
    status.dataset.state = state;
    status.textContent = message;
  };
  ui.hidden = false;
  const thisTab = target.options[0];
  let tabBlocked: string | undefined;
  if (!crossOriginIsolated || typeof SharedArrayBuffer !== "function") {
    tabBlocked = "Cross-origin isolation is unavailable. Open the loopback URL printed by fabric open, or serve this page as a top-level document on HTTPS or loopback with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.";
  } else if (!("Suspending" in WebAssembly) || !("promising" in WebAssembly)) {
    tabBlocked = "This browser lacks WebAssembly JavaScript Promise Integration. Open the loopback URL in Chromium.";
  }
  if (tabBlocked) {
    show("blocked", tabBlocked);
    if (thisTab) thisTab.disabled = true;
  } else {
    show("idle", "Each command starts a fresh Linux guest.");
    fields.disabled = false;
  }

  // fabric open puts a per-session token in the fragment. A static copy of the page has none.
  const token = new URLSearchParams(location.hash.slice(1)).get("session");
  async function fabric<T>(path: string, body: unknown = {}): Promise<T> {
    const response = await fetch(path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = value !== null && typeof value === "object" && "error" in value ? String(value.error) : `HTTP ${response.status}`;
      throw new Error(error);
    }
    return value as T;
  }
  const fleetUnavailable = (why: string) => {
    fabricStatus.dataset.fabric = "unavailable";
    fabricStatus.textContent = `The fleet is unavailable. ${why} This tab can still run its own guest.`;
  };
  void (async () => {
    if (!token) {
      fleetUnavailable("This page was not opened by fabric open, so it cannot submit jobs through a provider.");
      return;
    }
    try {
      const view = await fabric<FabricView>("/api/providers");
      if (!view.available) {
        fleetUnavailable(view.reason);
        return;
      }
      providerList.replaceChildren(...view.providers.map(({ name, state, id }) => {
        const item = document.createElement("li");
        item.textContent = `${name} · ${state} · ${id}`;
        return item;
      }));
      providerList.hidden = false;
      target.append(new Option("Fleet (any ready provider)", "fleet"));
      for (const { path, owner, why } of view.workspaces) {
        const option = new Option(owner ? `${path} on ${owner}` : `${path} (${why})`, path);
        option.disabled = !owner;
        target.append(option);
      }
      fabricStatus.dataset.fabric = "available";
      fabricStatus.textContent = `Fabric ${view.fabricName}. Fleet and workspace jobs are submitted by this machine's provider.`;
      if (tabBlocked) {
        target.value = "fleet";
        fields.disabled = false;
      }
    } catch (error) {
      fleetUnavailable(error instanceof Error ? error.message : String(error));
    }
  })();

  const runInTab = async () => {
    const manifest = new URL("/web/mf-manifest.json", location.origin);
    const signal = AbortSignal.timeout(90_000);
    const response = await fetch(new URL("unkernel.wasm", manifest), { signal });
    if (!response.ok) throw new Error(`Could not load the browser kernel (HTTP ${response.status}). Run npm run build.`);
    const kernel = new Uint8Array(await response.arrayBuffer());
    const imageSha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", kernel)).toHex();
    const machine = await loadBrowserRemote<BrowserMachine>(manifest, "machine");
    if (typeof machine?.run !== "function") throw new Error("The web remote does not expose machine.run");
    const resources = { cpus: 1, memoryMiB: 128 };
    const ran = await machine.run("/bin/sh", ["-ec", script.value], { ...resources, kernel, signal });
    signal.throwIfAborted();
    stdout.textContent = ran.stdout;
    stderr.textContent = ran.stderr;
    receipt.textContent = JSON.stringify({
      backend: "browser-wasm",
      imageSha256,
      exitCode: ran.exitCode,
      requestedCpus: resources.cpus,
      requestedMemoryMiB: resources.memoryMiB,
      totalMs: ran.timing.totalMs,
    }, null, 2);
    result.hidden = false;
    show("finished", ran.exitCode === null ? "Command ended without an exit code." : `Command exited with code ${ran.exitCode}.`);
  };

  const runThroughFabric = async (where: string) => {
    const ran = where === "fleet"
      ? await fabric<FabricRun>("/api/fleet", { script: script.value })
      : await fabric<FabricRun>("/api/workspace", { script: script.value, cwd: where });
    if (!("receipt" in ran)) throw new Error(`The job was ${ran.status}. ${ran.message}`);
    stdout.textContent = ran.stdout;
    stderr.textContent = ran.stderr;
    receipt.textContent = JSON.stringify(ran.receipt, null, 2);
    result.hidden = false;
    const on = `on ${ran.receipt.provider.name} (${ran.receipt.backend.kind})`;
    show("finished", ran.status === "killed" ? `Command was killed by ${ran.signal} ${on}.` : `Command exited with code ${ran.exitCode} ${on}.`);
  };

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled || !script.value.trim()) return;
    const where = target.value;
    fields.disabled = true;
    result.hidden = true;
    stdout.textContent = stderr.textContent = receipt.textContent = "";
    show("running", where === "tab" ? "Starting the Linux guest…"
      : where === "fleet" ? "Submitting the job to the fleet…" : `Running the command in ${where}…`);
    try {
      if (where === "tab") await runInTab();
      else await runThroughFabric(where);
    } catch (error) {
      show("failed", error instanceof Error ? error.message : String(error));
    } finally {
      fields.disabled = false;
    }
  });
}

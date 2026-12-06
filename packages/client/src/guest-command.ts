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

export function mountGuestCommand() {
  const ui = document.querySelector<HTMLElement>("#guest-command");
  const form = ui?.querySelector("form");
  const fields = form?.querySelector("fieldset");
  const script = form?.querySelector("textarea");
  const status = ui?.querySelector<HTMLElement>('[role="status"]');
  const result = ui?.querySelector("section");
  const stdout = result?.querySelector('[aria-labelledby="guest-stdout"]');
  const stderr = result?.querySelector('[aria-labelledby="guest-stderr"]');
  const receipt = result?.querySelector('[aria-labelledby="guest-receipt"]');
  if (!ui || !form || !fields || !script || !status || !result || !stdout || !stderr || !receipt) {
    throw new Error("The browser guest form is missing");
  }
  const show = (state: string, message: string) => {
    status.dataset.state = state;
    status.textContent = message;
  };
  ui.hidden = false;
  if (!crossOriginIsolated || typeof SharedArrayBuffer !== "function") {
    show("blocked", "Cross-origin isolation is unavailable. Open the loopback URL printed by fabric open, or serve this page as a top-level document on HTTPS or loopback with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.");
    return;
  }
  if (!("Suspending" in WebAssembly) || !("promising" in WebAssembly)) {
    show("blocked", "This browser lacks WebAssembly JavaScript Promise Integration. Open the loopback URL in Chromium.");
    return;
  }
  show("idle", "Each command starts a fresh Linux guest.");
  fields.disabled = false;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled || !script.value.trim()) return;
    fields.disabled = true;
    result.hidden = true;
    stdout.textContent = stderr.textContent = receipt.textContent = "";
    show("running", "Starting the Linux guest…");
    try {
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
    } catch (error) {
      show("failed", error instanceof Error ? error.message : String(error));
    } finally {
      fields.disabled = false;
    }
  });
}

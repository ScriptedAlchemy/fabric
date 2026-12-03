import { createInstance } from "@module-federation/enhanced/runtime";

const form = document.querySelector("form"), input = form.querySelector("input");
const button = form.querySelector("button"), output = document.querySelector("pre");
const host = createInstance({ name: "omarchy_browser_shell", remotes: [
  { name: "omarchy_installer", entry: new URL("/web/mf-manifest.json", location.href).href, type: "module" },
] });
try {
  const { launch, shell } = await host.loadRemote("omarchy_installer/startup");
  const vm = await launch({ iso: new URL("/omarchy-4.5.0-aarch64.iso", location.href).href });
  addEventListener("pagehide", () => { void vm.stop(); }, { once: true });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    try {
      const { stdout, stderr, exitCode } = await shell(vm, ["-c", input.value]);
      output.textContent = stdout + stderr + (exitCode ? "\nExit " + exitCode : "");
    } catch (error) {
      output.textContent = error.message;
    } finally {
      button.disabled = false;
      input.focus();
    }
  });
  button.disabled = false;
  form.requestSubmit();
} catch (error) {
  output.textContent = error.message;
}

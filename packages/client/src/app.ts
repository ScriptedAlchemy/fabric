import { bootBrowserMachine } from "./browser.ts";
import { mountGuestCommand } from "./guest-command.ts";

const form = document.querySelector<HTMLFormElement>("#remote-form");
const output = form?.querySelector("output");
const manifest = form?.elements.namedItem("manifest");
const directory = form?.elements.namedItem("directory");
if (!form || !output || !(manifest instanceof HTMLInputElement) || !(directory instanceof HTMLInputElement)) {
  throw new Error("The remote form is missing");
}
if (new URLSearchParams(location.search).has("guest")) {
  form.hidden = true;
  mountGuestCommand();
}
const controls = Array.from(form.elements).filter(control => control instanceof HTMLInputElement || control instanceof HTMLButtonElement);
const status = output;
async function identify(source: string | FileList) {
  for (const input of controls) input.disabled = true;
  status.value = "Booting…";
  try {
    const vm = await bootBrowserMachine(source);
    try {
      const result = await vm.exec("uname", ["-sm"]);
      if (result.exitCode !== 0) throw new Error(result.stderr);
      status.value = result.stdout.trim();
    } finally {
      await vm.stop();
    }
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error);
  } finally {
    for (const input of controls) input.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  void identify(manifest.value);
});
directory.addEventListener("change", () => {
  if (directory.files?.length) void identify(directory.files);
});

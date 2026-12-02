import { bootBrowserMachine } from "./browser.mjs";

const form = document.querySelector("#remote-form");
const output = form.querySelector("output");
async function identify(source) {
  for (const input of form.elements) input.disabled = true;
  output.value = "Booting…";
  try {
    const vm = await bootBrowserMachine(source, { memoryMiB: 128 });
    try {
      const result = await vm.exec("uname", ["-sm"]);
      if (result.exitCode !== 0) throw new Error(result.stderr);
      output.value = result.stdout.trim();
    } finally {
      await vm.stop();
    }
  } catch (error) {
    output.value = error.message;
  } finally {
    for (const input of form.elements) input.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  void identify(form.elements.manifest.value);
});
form.elements.directory.addEventListener("change", event => {
  if (event.target.files.length) void identify(event.target.files);
});

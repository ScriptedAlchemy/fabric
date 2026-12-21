import * as Effect from "effect/Effect";
import { errorMessage } from "@fabric/contract/wire";
import { browserMachine } from "./browser.ts";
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
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const vm = yield* browserMachine(source);
      return yield* Effect.tryPromise({
        try: signal => vm.exec("uname", ["-sm"], { signal }),
        catch: error => error,
      });
    })));
    if (result.exitCode !== 0) throw new Error(result.stderr);
    status.value = result.stdout.trim();
  } catch (error) {
    status.value = errorMessage(error);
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

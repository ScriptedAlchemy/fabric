import { createInstance } from "@module-federation/enhanced/runtime";
import { verify } from "./verify.mjs";

globalThis.verifyServices = (entries, expected, mode) => verify(createInstance({
  name: "browser_services_" + mode,
  remotes: Object.entries(entries).map(([name, entry]) => ({ name, entry, type: "module" })),
}), expected, mode);

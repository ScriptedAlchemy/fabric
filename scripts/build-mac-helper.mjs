import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { downloadGoModules } from "./go-download.mjs";

// Build and sign the macOS helper into ASSETS/darwin-arm64 and write ASSETS/NOTICES.txt for every platform package.
//   node scripts/build-mac-helper.mjs ASSETS
const output = resolve(process.argv[2]);
mkdirSync(output, { recursive: true });
const modules = ["native/vz/network", "native/vm-image/agent", "native/bazel"];
await downloadGoModules(modules);
execFileSync(process.execPath, ["scripts/build-native.mjs", "--helpers-only", join(output, "darwin-arm64")], { stdio: "inherit" });

function go(cwd, ...args) {
  const env = cwd.endsWith("agent") ? { ...process.env, GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" } : process.env;
  return execFileSync("go", args, { cwd, encoding: "utf8", env }).trim();
}
const goroot = go(".", "env", "GOROOT");
const compiler = go("native/vz/network", "env", "GOVERSION");
const notices = new Map([[`Go (helper ${compiler}, guest agent go1.26.4)`,
  existsSync(join(goroot, "LICENSE")) ? goroot : join(goroot, "..")]]);
for (const cwd of modules) {
  const packages = go(cwd, "list", "-mod=readonly", "-deps", "-f", "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}} {{.Dir}}{{end}}{{end}}", ".");
  for (const line of packages.split("\n")) {
    const [name, ...parts] = line.split(" ");
    if (name) notices.set(name, parts.join(" "));
  }
}
const licenses = [...notices].map(([name, dir]) => {
  if (!dir) throw new Error("Missing module source for " + name);
  return name + "\n" + readFileSync(join(dir, "LICENSE"), "utf8");
});
licenses.unshift(`These Go notices cover every @fabric/native-* package. Each package ships only
the parts built for its platform.
`);
writeFileSync(join(output, "NOTICES.txt"), licenses.join("\n"));

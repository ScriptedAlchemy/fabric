import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const output = resolve(process.argv[2]);
mkdirSync(output, { recursive: true });

function go(cwd, ...args) {
  const env = { ...process.env, GOARCH: "arm64", GOOS: "darwin", CGO_ENABLED: "1" };
  if (cwd.endsWith("agent")) Object.assign(env, { GOOS: "linux", CGO_ENABLED: "0" });
  return execFileSync("go", args, { cwd, encoding: "utf8", env }).trim();
}
const goroot = go(".", "env", "GOROOT");
const compiler = go("native/vz/network", "env", "GOVERSION");
const notices = new Map([[`Go (helper ${compiler}, guest agent go1.26.4)`,
  existsSync(join(goroot, "LICENSE")) ? goroot : join(goroot, "..")]]);
for (const cwd of ["native/vz/network", "native/vm-image/agent", "native/bazel"]) {
  const modules = go(cwd, "list", "-mod=readonly", "-deps", "-f", "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}} {{.Dir}}{{end}}{{end}}", ".");
  for (const line of modules.split("\n")) {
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

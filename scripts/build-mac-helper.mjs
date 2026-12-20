import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Build and sign the macOS helper into ASSETS/darwin-arm64 and write ASSETS/NOTICES.txt for every platform package.
//   node scripts/build-mac-helper.mjs ASSETS
const output = resolve(process.argv[2]);
mkdirSync(output, { recursive: true });
execFileSync(process.execPath, ["scripts/build-native.mjs", "--helpers-only", join(output, "darwin-arm64")], { stdio: "inherit" });

function go(cwd, ...args) {
  const env = cwd.endsWith("agent") ? { ...process.env, GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" } : process.env;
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
licenses.unshift(`These notices cover every @fabric/native-* package. Each package ships only
the parts built for its platform.

Linux 6.12.120 and Debian busybox-static 1:1.37.0-6+b9 (GPL-2.0)
See LICENSE-GPL-2.0.txt for the license. A package with a guest image includes
the recipe, configuration, patches and agent sources in source/vm-image.
https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.12.120.tar.xz
https://snapshot.debian.org/package/busybox/1%3A1.37.0-6/

BusyBox includes the GNU C Library (LGPL-2.1-or-later)
Copyright Free Software Foundation, Inc.
https://snapshot.debian.org/package/glibc/
See source/vm-image/LGPL-2.1.txt for the license.
`);
writeFileSync(join(output, "NOTICES.txt"), licenses.join("\n"));

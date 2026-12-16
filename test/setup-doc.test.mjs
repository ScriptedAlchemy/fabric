import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = file => readFileSync(join(root, file), "utf8");
const tag = "fabric-1.2.3-rc.1";

function documentedCommand() {
  const section = /^## Install a private GitHub[^\n]*\n([\s\S]*?)(?=^## )/m.exec(read("docs/setup.md"))?.[1];
  assert.ok(section, "docs/setup.md must have a private GitHub install section");
  const blocks = [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map(match => match[1]);
  const block = blocks.find(body => body.includes("gh release download") && body.includes("--github"));
  assert.ok(block, "docs/setup.md must document a private GitHub bootstrap command");
  return block;
}

function runBootstrap(t, { tampered }) {
  const directory = mkdtempSync(join(tmpdir(), "fabric-setup-doc-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const release = join(directory, "release");
  const bin = join(directory, "bin");
  const temporary = join(directory, "tmp");
  const home = join(directory, "home");
  for (const path of [release, bin, temporary, home]) mkdirSync(path, { recursive: true });

  const marker = join(directory, "installer-ran");
  const installLog = join(directory, "installer-args");
  const ghLog = join(directory, "gh-args");
  const validInstaller = `#!/bin/sh
set -eu
printf 'ran\\n' > "$FAKE_INSTALL_MARKER"
printf '%s\\n' "$@" > "$FAKE_INSTALL_LOG"
`;
  const tamperedInstaller = `#!/bin/sh
set -eu
# tampered
printf 'tampered-ran\\n' > "$FAKE_INSTALL_MARKER"
`;
  const digest = createHash("sha256").update(validInstaller).digest("hex");
  writeFileSync(join(release, "SHA256SUMS"), `${digest}  install.sh\n`);
  writeFileSync(join(release, "install.sh"), tampered ? tamperedInstaller : validInstaller);

  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
[ "$1" = release ]
[ "$2" = download ]
tag=$3
shift 3
repo=
dir=
patterns=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -R|--repo) repo=$2; shift 2 ;;
    -D|--dir) dir=$2; shift 2 ;;
    -p|--pattern) patterns="$patterns $2"; shift 2 ;;
    *) echo "unexpected gh argument: $1" >&2; exit 2 ;;
  esac
done
[ "$tag" = "$FAKE_GH_TAG" ]
[ "$repo" = "ScriptedAlchemy/unkernel-runner-lab" ]
[ -n "$dir" ]
for pattern in $patterns; do
  cp "$FAKE_RELEASE_DIR/$pattern" "$dir/$pattern"
done
`, { mode: 0o755 });

  const command = documentedCommand().replace(/^TAG='[^']*'/m, `TAG='${tag}'`);
  const result = spawnSync("sh", ["-c", command], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      TMPDIR: temporary,
      FABRIC_HOME: home,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_TAG: tag,
      FAKE_RELEASE_DIR: release,
      FAKE_INSTALL_MARKER: marker,
      FAKE_INSTALL_LOG: installLog,
    },
  });
  return {
    result,
    marker: existsSync(marker) ? readFileSync(marker, "utf8") : null,
    installLog: existsSync(installLog) ? readFileSync(installLog, "utf8") : null,
    ghLog: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : null,
  };
}

test("documented GitHub bootstrap rejects tampered install.sh before execution", t => {
  const { result, marker, installLog } = runBootstrap(t, { tampered: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.equal(marker, null, "tampered install.sh must not run");
  assert.equal(installLog, null);
});

test("documented GitHub bootstrap verifies and runs install.sh with --github TAG", t => {
  const { result, marker, installLog, ghLog } = runBootstrap(t, { tampered: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(marker, "ran\n");
  assert.equal(installLog, `--github\n${tag}\n`);
  assert.match(ghLog, new RegExp(`release download ${tag} -R ScriptedAlchemy/unkernel-runner-lab`));
  assert.match(ghLog, /-p SHA256SUMS/);
  assert.match(ghLog, /-p install\.sh/);
});

test("bootstrap docs describe installed release reuse and the native opt-in", () => {
  const setup = read("docs/setup.md");
  assert.match(setup, /fabric-0\.0\.0-experimental\.\d{8}T\d{6}Z\.g[0-9a-f]{12}(?![0-9a-f])/);
  assert.match(setup, /fabric-0\.0\.0-rc\.\d{8}T\d{6}Z\.g[0-9a-f]{12}(?![0-9a-f])/);
  assert.doesNotMatch(setup, /\.g[0-9a-f]{13,}/);
  assert.match(setup, /FABRIC_RELEASE_DIR/);
  assert.match(setup, /fabric add beta --release "\$FABRIC_RELEASE_DIR"/);
  assert.match(setup, /`--native`/);
  assert.match(setup, /`setup\/`/);
  assert.match(setup, /`--native-from/);
  assert.match(setup, /match the installed release commit/);

  const releasing = read("RELEASING.md");
  assert.match(releasing, /dashboard/);
  assert.match(releasing, /deletes the GitHub prerelease and its tag/);
  assert.match(releasing, /`GIT_\*`/);
  assert.match(releasing, /`setup\/`/);
});

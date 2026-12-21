import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { nativeJobProtocol } from "../packages/guest/src/native-image.ts";
import { helperSourceDigest, helperSources, isNativeSetupInput, readNativeImage } from "./native-image-check.mjs";
import { nativePackageName, nativePlatforms, root } from "./package-scope.mjs";

const imageShape = {
  arm64: { architecture: "arm64", pageSize: 4096, kernel: "Image" },
  "arm64-64k": { architecture: "arm64", pageSize: 65536, kernel: "Image" },
  x86_64: { architecture: "amd64", pageSize: 4096, kernel: "bzImage" },
};
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function guestNotice(image, variant) {
  const linux = image.inputs?.find(input => input.name === "linux");
  const busybox = image.packages?.["busybox-static"];
  if (!linux?.version || !linux.url || !busybox) throw new Error(`Missing ${variant} image metadata for the Linux and BusyBox notice`);
  const sourceVersion = busybox.replace(/\+b\d+$/, "");
  return `Linux ${linux.version} and Debian busybox-static ${busybox} (GPL-2.0)
See LICENSE-GPL-2.0.txt for the license. The recipe, configuration, patches
and agent sources are in source/vm-image.
${linux.url}
https://snapshot.debian.org/package/busybox/${encodeURIComponent(sourceVersion)}/

BusyBox includes the GNU C Library (LGPL-2.1-or-later)
Copyright Free Software Foundation, Inc.
https://snapshot.debian.org/package/glibc/
See source/vm-image/LGPL-2.1.txt for the license.
`;
}

export function stageNativePackage(stage, key, { buildDir, assets, sourceRoot = root }) {
  const platform = nativePlatforms[key];
  if (!platform) throw new TypeError(`Unknown native platform ${key}`);
  const files = ["bazel"];
  const bazel = JSON.parse(readFileSync(join(buildDir, "bazel/manifest.json"), "utf8"))[key];
  const helper = readFileSync(join(buildDir, "bazel", key));
  if (digest(helper) !== bazel) throw new Error(`Invalid Bazel helper for ${key}`);
  mkdirSync(join(stage, "bazel"), { recursive: true });
  writeFileSync(join(stage, "bazel", key), helper, { mode: 0o755 });
  writeFileSync(join(stage, "bazel/manifest.json"), JSON.stringify({ [key]: bazel }) + "\n");

  if (assets && platform.helpers.length) {
    const input = join(assets, key, "node/native");
    const manifest = JSON.parse(readFileSync(join(input, "manifest.json"), "utf8"))[key] ?? {};
    const records = {};
    mkdirSync(join(stage, "native", key), { recursive: true });
    for (const name of platform.helpers) {
      const record = manifest[name];
      if (!record) throw new Error(`Missing ${name} for ${key}`);
      if (typeof record.file !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(record.file)) throw new Error(`Invalid ${name} for ${key}`);
      const bytes = readFileSync(join(input, key, record.file));
      if (digest(bytes) !== record.sha256) throw new Error(`Invalid ${name} for ${key}`);
      if (record.source !== helperSourceDigest(sourceRoot, name)) {
        throw new Error(`${name} was built from other sources than ${helperSources[name].join(", ")}. Rebuild it with scripts/build-native.mjs --helpers-only`);
      }
      const target = join(stage, "native", key, record.file);
      writeFileSync(target, bytes);
      chmodSync(target, 0o755);
      records[name] = record;
    }
    writeFileSync(join(stage, "native/manifest.json"), JSON.stringify({ [key]: records }) + "\n");
    files.push("native");
  }

  const guestNotices = new Set();
  if (assets && platform.images.length) {
    // The kernel and BusyBox are GPL-2.0: their recipe, configuration, patches and agent sources travel with them.
    const recipe = join(sourceRoot, "native/vm-image");
    cpSync(recipe, join(stage, "source/vm-image"), {
      recursive: true, filter: path => isNativeSetupInput(relative(recipe, path).replaceAll("\\", "/")),
    });
    copyFileSync(join(sourceRoot, "third_party/unkernel/LICENSE"), join(stage, "LICENSE-GPL-2.0.txt"));
    for (const variant of platform.images) {
      const input = join(assets, "images", variant);
      const shape = imageShape[variant];
      const image = readNativeImage(input, join(stage, "source/vm-image"), variant);
      if (!image || image.localTestOnly || image.format !== 1 || image.agentProtocol !== nativeJobProtocol ||
          image.architecture !== shape.architecture || image.pageSize !== shape.pageSize ||
          image.kernel !== shape.kernel || image.initramfs !== "initramfs.cpio.gz") {
        throw new Error(`Expected a production ${variant} guest image`);
      }
      guestNotices.add(guestNotice(image, variant));
      const output = join(stage, "native-vm", variant);
      mkdirSync(output, { recursive: true });
      for (const name of [image.kernel, image.initramfs]) {
        const bytes = readFileSync(join(input, name));
        const entry = image.files[name];
        if (entry.bytes !== bytes.length || entry.sha256 !== digest(bytes)) throw new Error(`Invalid guest artifact ${variant}/${name}`);
        writeFileSync(join(output, name), bytes);
      }
      copyFileSync(join(input, "manifest.json"), join(output, "manifest.json"));
    }
    files.push("native-vm", "source", "LICENSE-GPL-2.0.txt");
  }
  if (assets) {
    const notices = join(assets, "NOTICES.txt");
    if (!existsSync(notices)) throw new Error("The native assets have no NOTICES.txt. Build it with scripts/build-native-notices.mjs");
    writeFileSync(join(stage, "NOTICES.txt"), [...guestNotices, readFileSync(notices, "utf8")].join("\n"));
    files.push("NOTICES.txt");
  }
  return {
    name: nativePackageName(key),
    description: `Fabric's prebuilt native runtime for ${key}`,
    os: [platform.os],
    cpu: [platform.cpu],
    files,
  };
}

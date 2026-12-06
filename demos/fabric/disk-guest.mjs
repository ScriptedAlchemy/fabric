export const quoteShell = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

/** Shell lines that mount `device` at `root` with /proc, /dev, /sys and the affinity helper inside. */
export function mountGuestDisk({ readOnly = false, device = "/dev/wda", root = "/buildroot" } = {}) {
  const target = quoteShell(root), pin = quoteShell(`${root}/pin`);
  return `mkdir -p ${target} && mount -t ext4 ${readOnly ? "-o ro,noload " : ""}${quoteShell(device)} ${target}
for fs in proc dev sys; do mount -o bind /$fs ${target}/$fs; done
${readOnly ? "" : `mkdir -p ${pin} && `}mount -t tmpfs tmpfs ${pin} && cp /tmp/pin ${pin}/pin`;
}

/** Run a shell in the mounted image, optionally through an affinity wrapper. */
export function inGuestRoot(script, env, prefix = "", root = "/buildroot") {
  const assignments = Object.entries(env).map(([name, value]) => quoteShell(`${name}=${value}`)).join(" ");
  return `chroot ${quoteShell(root)} /usr/bin/env ${assignments} ${prefix}/bin/sh -ec ${quoteShell(script)}`;
}

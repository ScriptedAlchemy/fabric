const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

/** Shell lines that mount `device` at `root` with /proc, /dev, /sys and the affinity helper inside. */
export function mountGuestDisk({ readOnly = false, device = "/dev/wda", root = "/buildroot" } = {}) {
  return `mkdir -p ${root} && mount -t ext4 ${readOnly ? "-o ro,noload " : ""}${device} ${root}
for fs in proc dev sys; do mount -o bind /$fs ${root}/$fs; done
${readOnly ? "" : `mkdir -p ${root}/pin && `}mount -t tmpfs tmpfs ${root}/pin && cp /tmp/pin ${root}/pin/pin`;
}

/** Run a shell in the mounted image, optionally through an affinity wrapper. */
export function inGuestRoot(script, env, prefix = "", root = "/buildroot") {
  const assignments = Object.entries(env).map(([name, value]) => quote(`${name}=${value}`)).join(" ");
  return `chroot ${root} /usr/bin/env ${assignments} ${prefix}/bin/sh -ec ${quote(script)}`;
}

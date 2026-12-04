const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export function mountGuestDisk({ readOnly = false } = {}) {
  return `mkdir -p /buildroot && mount -t ext4 ${readOnly ? "-o ro,noload " : ""}/dev/wda /buildroot
for fs in proc dev sys; do mount -o bind /$fs /buildroot/$fs; done
${readOnly ? "" : "mkdir -p /buildroot/pin && "}mount -t tmpfs tmpfs /buildroot/pin && cp /tmp/pin /buildroot/pin/pin`;
}

/** Run a shell in the mounted image, optionally through an affinity wrapper. */
export function inGuestRoot(script, env, prefix = "") {
  const assignments = Object.entries(env).map(([name, value]) => quote(`${name}=${value}`)).join(" ");
  return `chroot /buildroot /usr/bin/env ${assignments} ${prefix}/bin/sh -ec ${quote(script)}`;
}

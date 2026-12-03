set -euo pipefail
source /etc/os-release
[[ $ID == omarchy && $BUILD_ID == 4.5.0 && $(uname -m) == aarch64 ]]
export SYSTEMD_IN_CHROOT=0 SEATD_VTBOUND=0 LIBSEAT_BACKEND=seatd
mkdir -p /run/dbus /run/udev
test -s /etc/machine-id || dbus-uuidgen > /etc/machine-id
dbus-daemon --system --fork --nopidfile
/usr/lib/systemd/systemd-udevd --daemon
udevadm trigger --action=add --subsystem-match=drm
udevadm trigger --action=add --subsystem-match=input
useradd --uid 1000 --create-home --groups video,input,render omarchy
export HOME=/home/omarchy USER=omarchy LOGNAME=omarchy LANG=C.UTF-8
export XDG_RUNTIME_DIR=/run/user/1000 OMARCHY_PATH=/usr/share/omarchy
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus AQ_DRM_DEVICES=/dev/dri/card0 HYPRLAND_NO_SD_VARS=1
install -d -m 700 -o omarchy -g omarchy "$XDG_RUNTIME_DIR"
user() { setpriv --reuid=omarchy --regid=omarchy --init-groups "$@"; }
user dbus-daemon --session --fork --address="$DBUS_SESSION_BUS_ADDRESS"
user env OMARCHY_THEME_HEADLESS=1 omarchy-theme-set 'Tokyo Night' > /tmp/theme.log 2>&1 || { cat /tmp/theme.log >&2; exit 1; }
mkfifo /tmp/seat-ready
seatd -g video -n 3 3>/tmp/seat-ready > /tmp/seat.log 2>&1 &
read -r < /tmp/seat-ready
wait_for_process() {
  if ! kill -0 "$1" || (( SECONDS >= $2 )); then
    cat "$3" >&2
    exit 1
  fi
  sleep .3
}
printf '%s\n' 'hl.config({ input = { repeat_rate = 0 } })' >> "$HOME/.config/hypr/input.lua"
user start-hyprland </dev/null > /tmp/hypr.log 2>&1 &
desktop=$!
until compgen -G "$XDG_RUNTIME_DIR/hypr/*/.socket.sock" >/dev/null; do
  wait_for_process "$desktop" 90 /tmp/hypr.log
done
sig=$(find "$XDG_RUNTIME_DIR/hypr" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | head -1)
export HYPRLAND_INSTANCE_SIGNATURE=$sig
WAYLAND_DISPLAY=$(find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'wayland-*' -type s -printf '%f\n' | head -1)
export WAYLAND_DISPLAY
background=$(readlink -f "$HOME/.local/state/omarchy/current/background")
user env QT_QUICK_BACKEND=software OMARCHY_STARTUP_BACKGROUND="$background" QS_DISABLE_FILE_WATCHER=1 quickshell -n -p "$OMARCHY_PATH/shell" </dev/null > /tmp/quickshell.log 2>&1 &
shell_pid=$!
user foot -e bash -c 'source /etc/os-release; printf "%s %s\n" "$NAME" "$BUILD_ID"; uname -m; cd; exec bash --norc' </dev/null > /tmp/foot.log 2>&1 &
term=$!
until user hyprctl -j clients 2>/dev/null | jq -e 'any(.[]; .class == "foot" and .mapped and (.xwayland == false))' >/dev/null; do
  wait_for_process "$term" 120 /tmp/foot.log
done
until user hyprctl -j layers | jq -e 'any(.. | objects; .namespace == "omarchy-bar" and .alpha > 0)' >/dev/null 2>&1; do
  wait_for_process "$shell_pid" 150 /tmp/quickshell.log
done
errors=$(user hyprctl configerrors)
[[ -z $errors ]] || { echo "$errors" >&2; exit 1; }

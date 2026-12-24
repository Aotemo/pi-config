#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ $(uname -s) == Linux && $EUID != 0 ]] || { echo 'Run as a Linux desktop or SSH user, not root.' >&2; exit 1; }
/usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo 'Python 3.10+ required.' >&2; exit 1; }
systemctl --user show-environment >/dev/null
config="$HOME/.config"
units="$config/systemd/user"
mkdir -p "$config/pi-preview" "$config/pi-remote-bridge" "$units" "$config/user-tmpfiles.d"
install -Dm700 pi_bridge.py "$HOME/.local/bin/pi_bridge.py"
install -Dm700 pi-fetch-image "$HOME/.local/bin/pi-fetch-image"
install -Dm700 pi-open-image "$HOME/.local/bin/pi-open-image"
install -Dm700 preview.py "$HOME/.local/lib/pi-preview/preview.py"
if [[ ! -e "$config/pi-preview/roots.txt" ]]; then
    printf '%s\n' '~/Videos' '~/Pictures' > "$config/pi-preview/roots.txt"
fi
install -m600 pi-preview.service pi-clipboard-clean.service pi-clipboard-clean.timer "$units/"
cleanup="$config/user-tmpfiles.d/pi-clipboard.conf"
rule="d /tmp/pi-clipboard-$EUID 0700 - - 1d"
if [[ ! -f "$cleanup" ]] || ! grep -Fxq "$rule" "$cleanup"; then
    printf '%s\n' "$rule" >> "$cleanup"
fi
systemctl --user daemon-reload
systemctl --user enable pi-preview.service pi-clipboard-clean.timer
systemctl --user restart pi-preview.service pi-clipboard-clean.timer
touch "$config/pi-remote-bridge/enabled"
echo 'Bridge enabled. Configure SSH, pair your desktop and run /reload in Pi.'

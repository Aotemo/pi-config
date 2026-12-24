#!/bin/bash
set -euo pipefail
umask 077
host=${1:-}
if [[ $(uname -s) != Darwin || ( $host != --update && ! $host =~ ^[a-zA-Z0-9_][a-zA-Z0-9_@.-]*$ ) ]]; then
    echo 'Usage: bash install.sh SSH_HOST | --update (on Mac)' >&2
    exit 1
fi
cd "$(dirname "$0")"
base="$HOME/Library/Application Support/PiClipboard"
label=local.pi.clipboard
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
mkdir -p "$base/peers" "$HOME/Library/LaunchAgents"
chmod 700 "$base" "$base/peers"
work=$(mktemp -d "$base/install.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
xcrun swiftc -swift-version 5 Clipboard.swift -o "$work/pi-clipboard"
plutil -create xml1 "$work/service.plist"
plutil -insert Label -string "$label" "$work/service.plist"
plutil -insert ProgramArguments -xml '<array/>' "$work/service.plist"
plutil -insert ProgramArguments.0 -string "$base/pi-clipboard" "$work/service.plist"
plutil -insert KeepAlive -bool YES "$work/service.plist"
plutil -insert LimitLoadToSessionType -string Aqua "$work/service.plist"
plutil -lint "$work/service.plist"
if ! launchctl print "$domain/$label" >/dev/null 2>&1 && lsof -nP -iTCP:18944 -sTCP:LISTEN >/dev/null; then
    echo 'Port 18944 already in use.' >&2
    exit 1
fi
if [[ $host == --update ]]; then
    if ! compgen -G "$base/peers/*.key" >/dev/null; then
        echo 'No pairing found. Run bash install.sh SSH_HOST first.' >&2
        exit 1
    fi
else
# Pair over an authenticated SSH session. Never expose the key in process arguments.
openssl rand 32 > "$work/peer.key"
hexdump -v -e '1/1 "%02x"' "$work/peer.key" | ssh -T -o ClearAllForwardings=yes "$host" '
    set -eu
    umask 077
    test -x "$HOME/.local/bin/pi-fetch-image"
    dir="$HOME/.config/pi-clipboard"
    mkdir -p "$dir"
    chmod 700 "$dir"
    tmp=$(mktemp "$dir/token.XXXXXXXX")
    cat > "$tmp"
    test "$(wc -c < "$tmp")" -eq 64
    mv -f "$tmp" "$dir/token"
'
mv "$work/peer.key" "$base/peers/$host.key"
fi
launchctl bootout "$domain/$label" 2>/dev/null || true
mv "$work/pi-clipboard" "$base/pi-clipboard"
mv "$work/service.plist" "$plist"
launchctl bootstrap "$domain" "$plist"
if [[ $host == --update ]]; then
    echo 'Pi Clipboard updated. Existing pairings retained. Paste a new image to preview it.'
else
    echo "Paired $host. See README.md to start a single dedicated tunnel; do not add forwarding to every login."
fi

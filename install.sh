#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
agent_dir=${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}

if [[ "$agent_dir" != /* ]]; then
  printf 'PI_CODING_AGENT_DIR must be an absolute path.\n' >&2
  exit 1
fi
for cmd in node npm pi; do
  if ! command -v "$cmd" >/dev/null; then
    printf 'Install %s and put it on PATH before continuing.\n' "$cmd" >&2
    exit 1
  fi
done

(
  cd "$repo_dir"
  npm ci --include=dev --ignore-scripts --no-audit --no-fund
  npm run build
)

pi install "$repo_dir"
pi install npm:@estebanforge/pi-antigravity-bridge@1.19.1

mkdir -p "$agent_dir/agents"
for source in "$repo_dir"/agents/*.md; do
  target="$agent_dir/agents/${source##*/}"
  if [[ ! -e "$target" && ! -L "$target" ]]; then
    ln -s "$source" "$target"
  fi
done

if [[ ! -e "$agent_dir/pi-skins.json" && ! -L "$agent_dir/pi-skins.json" ]]; then
  cp "$repo_dir/config/pi-skins.json" "$agent_dir/pi-skins.json"
fi

printf 'Pi plugins and skills are ready. Restart Pi or run /reload.\n'

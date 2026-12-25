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

node - "$repo_dir/config/qwen-token-plan-individual-cn.json" "$agent_dir/models.json" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [sourcePath, targetPath] = process.argv.slice(2);
const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
const raw = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : undefined;
const target = raw === undefined ? {} : JSON.parse(raw);
let changed = raw === undefined;

target.providers ??= {};
for (const [providerId, providerConfig] of Object.entries(source.providers ?? {})) {
  const targetProvider = (target.providers[providerId] ??= {});
  targetProvider.models ??= [];
  const modelKeys = new Set(targetProvider.models.map((model) => `${model.type ?? "chat"}:${model.id}`));
  for (const model of providerConfig.models ?? []) {
    const key = `${model.type ?? "chat"}:${model.id}`;
    if (modelKeys.has(key)) continue;
    targetProvider.models.push(model);
    modelKeys.add(key);
    changed = true;
  }
  for (const [key, value] of Object.entries(providerConfig)) {
    if (key === "models" || targetProvider[key] !== undefined) continue;
    targetProvider[key] = value;
    changed = true;
  }
}

if (changed) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(target, null, 2)}\n`);
}
NODE

printf 'Pi plugins and skills are ready. Restart Pi or run /reload.\n'

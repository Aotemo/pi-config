# pi-skins

Skins for [pi](https://pi.dev): 2 palettes, skinned tool rows, a shimmering working
indicator, one status line with turn stats and model speed, and Mermaid fences drawn as
terminal art.

This is a deliberately small port of [claude-skins](https://github.com/hellosverre/claude-skins)
to pi's extension API. It redraws what pi lets an extension own; it does not replace the
assistant message renderer.

## What it does

| Part | Effect |
|---|---|
| Skin | One of `dracula` (default), `nord`; design more with Claude |
| Tool rows | Status node, kind colour, label, target and duration; a compact result line; expand with `ctrl+o` (or a click) for pi's own diff, syntax highlighting and full output |
| Theme | The skin recolours pi's own theme too: markdown, diffs, editor, syntax highlighting, message backgrounds. It is written as a pi theme file and named in pi's `theme` setting, so a restart keeps it |
| Spinner | The skin's glyphs and colour in pi's working indicator |
| Status bar | One line: current skin, tools this turn, lines added and removed, turn time, and live/final model speed |
| Speed | Tokens per second, output tokens, TTFT and generation time from `before_provider_request` and stream deltas; shown in the status line |
| Mermaid | ` ```mermaid ` fences become monospace diagrams after the reply finishes; streaming replies are left alone |
| Design tool | Claude can call `skins_design` to make a custom skin from a mood, a brand or another theme; a `skin-designer` skill explains how |

Light and dark skins follow pi's theme appearance. `SKINS_THEME=light` or
`SKINS_THEME=dark` forces one.

## Install

Use the [repository installer](../../README.md) to install the full configuration.
From this directory, you can also install or try just the skins package:

```bash
pi install "$PWD"
pi -e "$PWD"
```

Restart pi after installing. The `dracula` skin is on. Settings live in
`~/.pi/agent/pi-skins.json`; each skin's pi theme is written to
`~/.pi/agent/themes/pi-skins-<name>.json` and selected by name, so pi applies it on every start,
`/reload` and session switch. Speed stats are provided by pi-skins, so the separate
`model-speed` extension is no longer needed.

## Use

| Command | What it does |
|---|---|
| `/skin` | Pick a skin |
| `/skin <name>` | Switch to that skin |
| `/skin list` | Pick from every skin |
| `/skin off` · `on` | Back to pi's own look, or skins back on |
| `/skin icons unicode\|ascii` | Glyph set |
| `/skin spinner on\|off` | Custom working indicator |
| `/skin status on\|off` | Skins status line |
| `/skin speed on\|off` | Speed parts in the status line |
| `/skin theme on\|off` | Recolour pi's own theme, or keep pi's |
| `/skin charts on\|off` | Mermaid fences as terminal art |
| `/skin help` | The command list |

Tool rows expand with pi's normal expansion key (`ctrl+o`) or a click. The expanded view is
pi's own renderer, so diffs, highlighting, images and large output keep their usual behavior.

### Design one with Claude

Ask "make me a skin that feels like a sunset". The `skins_design` tool lets Claude call
`show`, `save`, `apply`, `delete` and `settings`, and the change applies while you watch.
Repainting a built-in skin saves it as a made skin under its own name.

## What it does not do

These need a renderer pi does not expose to extensions, or a surface pi does not have:

- Assistant reply cards: tables, code, math and alerts stay pi's own Markdown rendering.
  Pi already renders tables, LaTeX as Unicode, and code with highlight.js.
- Per-block copy or fold controls inside replies.
- Desktop app SVG cards, or a desktop surface at all. Pi is a terminal TUI.
- Context and cost meters: pi's own footer already shows context, tokens and cost, so pi-skins
  does not duplicate them.
- The prompt outline: pi's editor is its own component.
- Replacing the footer: pi-skins adds a single status entry instead, so pi's footer keeps its
  model, branch, token and cost information.
- Rebuilding the skin theme when the terminal switches light/dark mid-session; run
  `/skin <name>` again, or restart pi.

## Develop

Requires Node 22.19+ and pi 1.7.0. Pi supplies the runtime APIs; for type checking,
the workspace uses development copies of the same APIs. From the repository root:

```bash
npm ci --include=dev --ignore-scripts
npm run check --workspace pi-skins
```

Run `/reload` after changing a package that is already installed.

## Credits

The palettes and skin names come from [claude-skins](https://github.com/hellosverre/claude-skins)
(MIT). The speed tracker is adapted from the `model-speed` pi extension. Terminal Mermaid layouts are drawn by
[beautiful-mermaid](https://github.com/lukilabs/beautiful-mermaid) (MIT), bundled in
`src/vendor/mermaid-ascii.js`. See `THIRD_PARTY_NOTICES.md`.

MIT.

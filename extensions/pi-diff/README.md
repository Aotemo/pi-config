# pi-diff

Pi extension: review the changes made by the session's `edit` and `write` tools or the
current Git working tree in the right pane, and send line-anchored comments back to the
agent.

The pane comes from `../pi-right-pane`, which hosts every registered tab (this one plus
`tree`). Both packages must be installed.

## Usage

```
/pi-diff   open or close the diff tab
```

Or click `[diff ▸]` above the prompt.

- The file list shows every changed file with `+/-` counts and comment badges.
  `Enter` opens the selected file, `↑`/`↓` select, `Esc` returns focus to the prompt.
- `[Git]` switches to the working tree diff against `HEAD` plus untracked files;
  `[会话]` switches back. When a session has no tool edits yet and the working tree has
  changes, the pane opens on `Git` automatically.
- In the diff, `Enter` marks the first line of a comment, moving and pressing `Enter`
  again extends the range to a second line. `Esc` clears the range or returns to the
  file list. `←`/`→` switch files. Shift-click selects a range with the mouse.
- The composer is a normal pi editor: `Enter` saves, `Esc` cancels, `Ctrl+J` inserts a
  newline. Drafts are stored separately from the transcript, per session.
- `[评论 N]` lists drafts. `Enter` jumps to the anchored line, `[编辑]` edits the selected
  draft, `[删除]` removes the selected draft, `[清空]` removes all, `[发送]` submits every
  valid comment to pi as one user message while pi is idle.
- Comments whose original diff is no longer on the branch stay visible but are marked
  `已失效` and are not sent.
- Single-line comments show `●` in the gutter; multi-line comment ranges show `╭` and `│`;
  the cursor line shows `▶`.
- A saved comment is echoed in place under the last line of its range inside a rounded card
  (`└─▶ ╭─ 评论 #N · L… ── [编辑] [删除] ─╮`), wrapped to the pane width, so the review
  reads in context and can be edited or deleted directly. Comments whose anchor is gone are
  rendered in warning color with `已失效` and only offer `[删除]`.
- Added and removed lines carry a subtle theme-derived background tint, and paired edits
  highlight changed words/characters inline.
- Diffs wider than the pane wrap, with up to 8 rows per line.

## How it works

- `index.ts` records changes from `tool_result` events. `write` diffs are saved as
  session entries so branch navigation does not recompute them. If the original file is
  unavailable, the pane previews the written content without assuming the file was
  created or reporting invented line counts.
- `diff.ts` parses unified patches and uses jsdiff for full-file writes. Preview sizes
  and diff computation time are bounded.
- `drafts.ts` stores drafts separately from the transcript in the pi agent directory.
- `pane.ts` is the TUI view; it registers itself as the `diff` tab of `pi-right-pane`.
- `test/smoke-tmux.mjs /abs/path/to/pi` runs the pane in a temporary project and
  simulates a diff, a comment and the Git switch. It does not call a model.

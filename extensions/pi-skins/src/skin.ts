// Shapes shared by the skins and the rows they draw.

export type SkinSlot =
  | 'read'
  | 'write'
  | 'run'
  | 'search'
  | 'web'
  | 'mcp'
  | 'other'
  | 'user'
  | 'fg'
  | 'muted'
  | 'surface'
  | 'zebra'
  | 'border'
  | 'think'
  | 'ok'
  | 'err'
  | 'warn'

export type Kind = Exclude<
  SkinSlot,
  'fg' | 'muted' | 'surface' | 'zebra' | 'border' | 'think' | 'user' | 'ok' | 'err' | 'warn'
>

export type ToolKind = Kind

export type Palette = Readonly<Record<Exclude<SkinSlot, 'border' | 'think'>, string>> & {
  readonly border?: string
  readonly think?: string
}

export const colourOf = (palette: Palette, slot: SkinSlot): string => palette[slot] ?? palette.muted

export type Skin = {
  readonly name: string
  readonly label: string
  readonly palette: Palette
  readonly spinner: readonly string[]
  readonly done: readonly string[]
  readonly light?: Palette
}

export type IconSet = 'unicode' | 'ascii'

export type Icons = Readonly<
  Record<'running' | 'ok' | 'err' | 'interrupted' | 'done' | 'rail' | 'branch' | 'prompt', string>
> & { readonly frames: readonly string[] }

// Single-cell glyphs with no emoji presentation; each status has its own shape, not only a colour.
export const ICONS: Readonly<Record<IconSet, Icons>> = {
  unicode: {
    running: '○',
    ok: '●',
    err: '✕',
    interrupted: '◌',
    done: '◆',
    rail: '┃',
    branch: '─',
    prompt: '▍',
    frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  },
  ascii: {
    running: 'o',
    ok: '*',
    err: 'x',
    interrupted: '-',
    done: '>',
    rail: '|',
    branch: '-',
    prompt: '>',
    frames: ['|', '/', '-', '\\'],
  },
}

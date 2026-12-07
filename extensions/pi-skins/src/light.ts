import type { Palette, Skin, SkinSlot } from './skin.ts'

// Every skin works on a light background too. A skin may carry its own light palette;
// the rest are derived: body text goes near-black, bands go near-white, and each colour
// is deepened until it reads on white.

const channels = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
]

const toHex = (rgb: readonly number[]): string =>
  `#${rgb.map(value => Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, '0')).join('')}`

export const deepen = (hex: string, amount: number): string =>
  toHex(channels(hex).map(value => value * (1 - amount)))

type AccentSlot = Exclude<SkinSlot, 'fg' | 'muted' | 'surface' | 'zebra'>

function lightSlot(slot: AccentSlot, hex: string): string {
  if (slot === 'ok' || slot === 'warn') {
    return deepen(hex, 0.5)
  }

  if (slot === 'err') {
    return deepen(hex, 0.25)
  }

  return deepen(hex, 0.45)
}

export function isLightAppearance(theme: { appearance: 'dark' | 'light' }): boolean {
  const override = process.env.SKINS_THEME?.toLowerCase()

  return override === 'light' ? true : override === 'dark' ? false : theme.appearance === 'light'
}

export function toLight(palette: Palette): Palette {
  return {
    read: lightSlot('read', palette.read),
    write: lightSlot('write', palette.write),
    run: lightSlot('run', palette.run),
    search: lightSlot('search', palette.search),
    web: lightSlot('web', palette.web),
    mcp: lightSlot('mcp', palette.mcp),
    other: lightSlot('other', palette.other),
    user: lightSlot('user', palette.user),
    fg: '#1f1f1f',
    muted: '#6b6b6b',
    surface: '#ededed',
    zebra: '#f2f2f2',
    ...(palette.border === undefined ? {} : { border: lightSlot('border', palette.border) }),
    ...(palette.think === undefined ? {} : { think: lightSlot('think', palette.think) }),
    ok: lightSlot('ok', palette.ok),
    err: lightSlot('err', palette.err),
    warn: lightSlot('warn', palette.warn),
  }
}

export function mergeLight(baseLight: Palette, overrides: Partial<Record<SkinSlot, string>>): Palette {
  const pick = <K extends Exclude<AccentSlot, 'border' | 'think'>>(slot: K): string => {
    const hex = overrides[slot]

    return hex === undefined ? baseLight[slot] : lightSlot(slot, hex)
  }

  const border =
    overrides.border !== undefined ? lightSlot('border', overrides.border) : baseLight.border

  const think = overrides.think !== undefined ? lightSlot('think', overrides.think) : baseLight.think

  return {
    ...baseLight,
    read: pick('read'),
    write: pick('write'),
    run: pick('run'),
    search: pick('search'),
    web: pick('web'),
    mcp: pick('mcp'),
    other: pick('other'),
    user: pick('user'),
    ok: pick('ok'),
    err: pick('err'),
    warn: pick('warn'),
    ...(border === undefined ? {} : { border }),
    ...(think === undefined ? {} : { think }),
  }
}

export function forTheme(skin: Skin, isLight: boolean): Skin {
  if (!isLight) {
    return skin
  }

  return { ...skin, palette: skin.light ?? toLight(skin.palette) }
}

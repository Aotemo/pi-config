import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Color } from '@earendil-works/pi-tui'
import { parseColor } from '@earendil-works/pi-tui'

import { forTheme, isLightAppearance } from './light.ts'
import type { Palette, Skin } from './skin.ts'

const COLORS = new Map<string, Color>()
const PALETTES = new Map<string, Palette>()

export function clearPaletteCache(): void {
  PALETTES.clear()
}

export function colour(hex: string): Color {
  const cached = COLORS.get(hex)

  if (cached !== undefined) {
    return cached
  }

  const parsed = parseColor(hex)
  COLORS.set(hex, parsed)

  return parsed
}

export const paint = (theme: Theme, hex: string, text: string): string =>
  theme.style(text, { fg: colour(hex) })

export function paletteOf(skin: Skin, theme: Theme): Palette {
  const light = isLightAppearance(theme)
  const key = `${skin.name}:${light ? 'light' : 'dark'}`
  const cached = PALETTES.get(key)

  if (cached !== undefined) {
    return cached
  }

  const palette = forTheme(skin, light).palette
  PALETTES.set(key, palette)

  return palette
}

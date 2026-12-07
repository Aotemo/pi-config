import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { getAgentDir, type ThemeBg, type ThemeColor } from '@earendil-works/pi-coding-agent'

import { forTheme } from './light.ts'
import type { Palette, Skin } from './skin.ts'

// A pi theme built from a skin's palette: every role the transcript paints, mapped to the
// slot the skin gives it. It is written to <agent-dir>/themes so pi can load it by name:
// pi re-applies its saved theme setting on every start, /reload and session switch, and an
// in-memory theme handed to setTheme would be dropped there. A file keeps the skin in place.

export type Appearance = 'dark' | 'light'

const themesDir = (): string => join(getAgentDir(), 'themes')

export const themeName = (skin: Skin, appearance: Appearance): string =>
  `pi-skins-${skin.name}${appearance === 'light' ? '-light' : ''}`

const border = (palette: Palette): string => palette.border ?? palette.muted

const channels = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
]

const toHex = (rgb: readonly number[]): string =>
  `#${rgb.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`

const mix = (from: string, to: string, amount: number): string => {
  const a = channels(from)
  const b = channels(to)

  return toHex(a.map((value, index) => value + (b[index]! - value) * amount))
}

// The prompt outline reports the thinking level. One ramp from muted to the skin's thinking
// colour keeps every level the same hue, brightening as thinking deepens.
type ThinkingToken =
  | 'thinkingMinimal'
  | 'thinkingLow'
  | 'thinkingMedium'
  | 'thinkingHigh'
  | 'thinkingXhigh'
  | 'thinkingMax'

function thinking(palette: Palette): Record<ThinkingToken, string> {
  const to = palette.think ?? palette.user
  const from = palette.muted

  return {
    thinkingMinimal: mix(from, to, 0.25),
    thinkingLow: mix(from, to, 0.45),
    thinkingMedium: mix(from, to, 0.6),
    thinkingHigh: mix(from, to, 0.75),
    thinkingXhigh: mix(from, to, 0.88),
    thinkingMax: to,
  }
}

function foregrounds(palette: Palette): Record<ThemeColor, string> {
  return {
    accent: palette.user,
    border: border(palette),
    borderAccent: palette.user,
    borderMuted: palette.muted,
    success: palette.ok,
    error: palette.err,
    warning: palette.warn,
    muted: palette.muted,
    dim: palette.muted,
    text: palette.fg,
    thinkingText: palette.muted,
    scrollbarTrack: palette.surface,
    scrollbarThumb: palette.muted,
    searchMatchText: palette.fg,
    userMessageText: palette.fg,
    customMessageText: palette.muted,
    customMessageLabel: palette.user,
    toolTitle: palette.fg,
    toolOutput: palette.muted,
    mdHeading: palette.user,
    mdLink: palette.web,
    mdLinkUrl: palette.muted,
    mdCode: palette.run,
    mdCodeBlock: palette.fg,
    mdCodeBlockBorder: palette.muted,
    mdQuote: palette.muted,
    mdQuoteBorder: palette.muted,
    mdHr: palette.muted,
    mdListBullet: palette.user,
    toolDiffAdded: palette.ok,
    toolDiffRemoved: palette.err,
    toolDiffContext: palette.muted,
    syntaxComment: palette.muted,
    syntaxKeyword: palette.user,
    syntaxFunction: palette.run,
    syntaxVariable: palette.read,
    syntaxString: palette.ok,
    syntaxNumber: palette.web,
    syntaxType: palette.write,
    syntaxOperator: palette.muted,
    syntaxPunctuation: palette.muted,
    thinkingOff: palette.muted,
    ...thinking(palette),
    bashMode: palette.ok,
  }
}

function backgrounds(palette: Palette): Record<ThemeBg, string> {
  return {
    selectedBg: palette.surface,
    searchMatchBg: palette.zebra,
    userMessageBg: palette.surface,
    customMessageBg: palette.surface,
    toolPendingBg: palette.surface,
    toolSuccessBg: palette.surface,
    toolErrorBg: palette.surface,
  }
}

function document(skin: Skin, appearance: Appearance): string {
  const themed = forTheme(skin, appearance === 'light')

  return `${JSON.stringify(
    {
      $schema: 'https://pi.dev/schemas/theme.schema.json',
      name: themeName(skin, appearance),
      appearance,
      colors: { ...foregrounds(themed.palette), ...backgrounds(themed.palette) },
    },
    null,
    2,
  )}\n`
}

const unchanged = (path: string, content: string): boolean => {
  try {
    return readFileSync(path, 'utf8') === content
  } catch {
    return false
  }
}

// Both appearances are written: the terminal may report the other one on the next start.
export function writeThemes(skin: Skin): void {
  const dir = themesDir()

  for (const appearance of ['dark', 'light'] as const) {
    const path = join(dir, `${themeName(skin, appearance)}.json`)
    const content = document(skin, appearance)

    if (unchanged(path, content)) {
      continue
    }

    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(path, content, 'utf8')
    } catch {
      // Nothing else to do here: setTheme then fails and applyTheme reports it.
    }
  }
}

export function removeThemes(skinName: string): void {
  for (const suffix of ['', '-light']) {
    try {
      rmSync(join(themesDir(), `pi-skins-${skinName}${suffix}.json`), { force: true })
    } catch {
      // A leftover file is harmless: nothing names it once the skin is gone.
    }
  }
}

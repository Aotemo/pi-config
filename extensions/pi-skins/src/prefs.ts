import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getAgentDir } from '@earendil-works/pi-coding-agent'

import { skinNames } from './custom.ts'
import type { CustomSkin } from './custom.ts'

export type Prefs = {
  skin: string
  icons: 'unicode' | 'ascii'
  spinner: boolean
  status: boolean
  speed: boolean
  theme: boolean
  charts: boolean
  // The pi theme the person had before a skin was applied, restored by `/skin off`.
  previousTheme: string | null
}

export type Config = {
  prefs: Prefs
  custom: Record<string, CustomSkin>
}

export const DEFAULT_PREFS: Prefs = {
  skin: 'dracula',
  icons: 'unicode',
  spinner: true,
  status: true,
  speed: true,
  theme: true,
  charts: true,
  previousTheme: null,
}

const FILE = join(getAgentDir(), 'pi-skins.json')

const flagOr = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback

export function parsePrefs(raw: unknown, names: readonly string[]): Prefs {
  const saved = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const skin = saved.skin

  return {
    skin:
      typeof skin === 'string' && (skin === 'off' || names.includes(skin))
        ? skin
        : DEFAULT_PREFS.skin,
    icons: saved.icons === 'ascii' ? 'ascii' : 'unicode',
    spinner: flagOr(saved.spinner, DEFAULT_PREFS.spinner),
    status: flagOr(saved.status, DEFAULT_PREFS.status),
    speed: flagOr(saved.speed, DEFAULT_PREFS.speed),
    theme: flagOr(saved.theme, DEFAULT_PREFS.theme),
    charts: flagOr(saved.charts, DEFAULT_PREFS.charts),
    previousTheme: typeof saved.previousTheme === 'string' && saved.previousTheme !== '' ? saved.previousTheme : null,
  }
}

export function loadConfig(): Config {
  let saved: unknown = undefined

  try {
    saved = JSON.parse(readFileSync(FILE, 'utf8'))
  } catch {
    // No file yet, or one that cannot be read: start from the defaults.
  }

  const record = typeof saved === 'object' && saved !== null ? (saved as Record<string, unknown>) : {}
  const custom = parseCustom(record.custom)
  const prefs = parsePrefs(record.prefs, skinNames(custom))

  return { prefs, custom }
}

export function saveConfig(config: Config): void {
  try {
    mkdirSync(dirname(FILE), { recursive: true })
    writeFileSync(FILE, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  } catch {
    // The settings stay in memory for this session; the next write tries again.
  }
}

export function parseCustom(raw: unknown): Record<string, CustomSkin> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {}
  }

  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).flatMap(([name, value]) => {
      const made = parseMade(name, value)

      return made === null ? [] : [[name, made] as const]
    }),
  )
}

const HEX = /^#[0-9a-f]{6}$/i
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const SLOTS = new Set([
  'user', 'fg', 'muted', 'surface', 'zebra', 'border', 'think', 'ok', 'err', 'warn',
  'read', 'write', 'run', 'search', 'web', 'mcp', 'other',
])

function parseMade(name: string, raw: unknown): CustomSkin | null {
  if (!NAME.test(name) || typeof raw !== 'object' || raw === null) {
    return null
  }

  const saved = raw as Record<string, unknown>
  const base = typeof saved.base === 'string' ? saved.base : ''
  const label = typeof saved.label === 'string' && saved.label !== '' ? saved.label : name
  const palette: CustomSkin['palette'] = {}

  if (typeof saved.palette === 'object' && saved.palette !== null) {
    for (const [slot, hex] of Object.entries(saved.palette as Record<string, unknown>)) {
      if (SLOTS.has(slot) && typeof hex === 'string' && HEX.test(hex)) {
        palette[slot as keyof CustomSkin['palette']] = hex.toLowerCase()
      }
    }
  }

  const words = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((word): word is string => typeof word === 'string' && word.trim() !== '').map(word => word.trim()).slice(0, 12)
      : []

  return { name, label, base, palette, spinner: words(saved.spinner), done: words(saved.done) }
}

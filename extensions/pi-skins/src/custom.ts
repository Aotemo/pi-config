import { mergeLight } from './light.ts'
import type { Skin, SkinSlot } from './skin.ts'
import { SKINS } from './themes/index.ts'

export type CustomSkin = {
  name: string
  label: string
  base: string
  palette: Partial<Record<SkinSlot, string>>
  spinner: string[]
  done: string[]
}

export type Customs = Readonly<Record<string, CustomSkin>>

export const SLOTS: readonly SkinSlot[] = [
  'user',
  'fg',
  'muted',
  'surface',
  'zebra',
  'border',
  'think',
  'ok',
  'err',
  'warn',
  'read',
  'write',
  'run',
  'search',
  'web',
  'mcp',
  'other',
]

export const SLOT_HELP: Readonly<Record<SkinSlot, string>> = {
  user: 'accent: the prompt marker, the spinner and a kind with no colour of its own',
  fg: 'body text',
  muted: 'secondary text: commands, paths, timings',
  surface: 'background behind tool rows and your messages',
  zebra: 'every other table row; keep it a step off the background',
  border: 'outline around your typed prompt; follows muted until you set it',
  think: 'the top of the prompt outline thinking ramp; follows user until you set it',
  ok: 'a finished call',
  err: 'a failed call',
  warn: 'an interrupted call or a changed file',
  read: 'read and ls',
  write: 'edit and write',
  run: 'bash and powershell',
  search: 'grep and find',
  web: 'web tools',
  mcp: 'MCP tools',
  other: 'anything else',
}

const HEX = /^#[0-9a-f]{6}$/i
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/
const MAX_WORDS = 12
const MAX_WORD = 24

const builtIn = (name: string): Skin | undefined => SKINS.find(skin => skin.name === name)

export const skinNames = (custom: Customs): string[] => [
  ...SKINS.map(skin => skin.name),
  ...Object.keys(custom).filter(name => builtIn(name) === undefined),
]

export function resolveSkin(name: string, custom: Customs): Skin | undefined {
  const own = builtIn(name)

  if (own !== undefined) {
    return own
  }

  const made = custom[name]

  if (made === undefined) {
    return undefined
  }

  const base = builtIn(made.base) ?? SKINS[0]

  if (base === undefined) {
    return undefined
  }

  return {
    name: made.name,
    label: made.label,
    palette: { ...base.palette, ...made.palette },
    ...(base.light === undefined ? {} : { light: mergeLight(base.light, made.palette) }),
    spinner: made.spinner.length > 0 ? made.spinner : base.spinner,
    done: made.done.length > 0 ? made.done : base.done,
  }
}

export type Draft = {
  name?: unknown
  label?: unknown
  base?: unknown
  palette?: unknown
  spinner?: unknown
  done?: unknown
}

function words(value: unknown, field: string, fallback: string[]): string[] | string {
  if (value === undefined) {
    return fallback
  }

  const valid =
    Array.isArray(value) &&
    value.length <= MAX_WORDS &&
    value.every(word => typeof word === 'string' && word.trim() !== '' && word.length <= MAX_WORD)

  return valid
    ? (value as string[]).map(word => word.trim())
    : `${field} must be up to ${MAX_WORDS} words of 1-${MAX_WORD} characters`
}

function palette(value: unknown, fallback: CustomSkin['palette']): CustomSkin['palette'] | string {
  if (value === undefined) {
    return fallback
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'palette must be an object of slot: "#rrggbb"'
  }

  const entries = Object.entries(value as Record<string, unknown>)
  const bad = entries.filter(
    ([slot, hex]) => !SLOTS.includes(slot as SkinSlot) || typeof hex !== 'string' || !HEX.test(hex),
  )

  if (bad.length > 0) {
    return `bad palette entries: ${bad.map(([slot]) => slot).join(', ')}. Slots: ${SLOTS.join(', ')}; values #rrggbb`
  }

  return { ...fallback, ...Object.fromEntries(entries.map(([slot, hex]) => [slot, (hex as string).toLowerCase()])) }
}

export function buildCustom(draft: Draft, existing: CustomSkin | undefined): CustomSkin | string {
  const name = typeof draft.name === 'string' ? draft.name.trim().toLowerCase() : ''

  if (!NAME.test(name)) {
    return 'name must be 1-32 lowercase letters, digits or hyphens'
  }

  if (builtIn(name) !== undefined || name === 'off') {
    return `"${name}" is taken by a built-in skin; pick another name`
  }

  const base = typeof draft.base === 'string' ? draft.base : (existing?.base ?? SKINS[0]?.name ?? '')

  if (builtIn(base) === undefined) {
    return `base must be one of ${SKINS.map(skin => skin.name).join(', ')}`
  }

  const label =
    typeof draft.label === 'string' && draft.label.trim() !== ''
      ? draft.label.trim().slice(0, 32)
      : (existing?.label ?? name)
  const colours = palette(draft.palette, existing?.palette ?? {})
  const spinner = words(draft.spinner, 'spinner', existing?.spinner ?? [])
  const done = words(draft.done, 'done', existing?.done ?? [])

  for (const result of [colours, spinner, done]) {
    if (typeof result === 'string') {
      return result
    }
  }

  return {
    name,
    label,
    base,
    palette: colours as CustomSkin['palette'],
    spinner: spinner as string[],
    done: done as string[],
  }
}

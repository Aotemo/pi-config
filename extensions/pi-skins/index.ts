import type {
  ExtensionAPI,
  ExtensionContext,
  MarkdownTransformer,
} from '@earendil-works/pi-coding-agent'

import { clearPaletteCache, paint, paletteOf } from './src/colour.ts'
import { resolveSkin, skinNames } from './src/custom.ts'
import { designTool } from './src/design.ts'
import type { DesignState } from './src/design.ts'
import { formatMs } from './src/format.ts'
import { isLightAppearance } from './src/light.ts'
import { mermaidTransformer } from './src/mermaid.ts'
import { DEFAULT_PREFS, loadConfig, saveConfig } from './src/prefs.ts'
import type { Prefs } from './src/prefs.ts'
import { toolRenderers } from './src/render.ts'
import { ICONS } from './src/skin.ts'
import type { Icons, Skin } from './src/skin.ts'
import { SpeedTracker } from './src/speed.ts'
import { themeName, writeThemes } from './src/theme.ts'
import type { Appearance } from './src/theme.ts'

const config = loadConfig()

let state: DesignState = { prefs: config.prefs, custom: config.custom }
let latest: ExtensionContext | undefined

let turnCount = 0
let turn = { tools: 0, added: 0, removed: 0, startedAt: 0, durationMs: 0, finished: false }
const speed = new SpeedTracker()

const pickWord = (words: readonly string[], index: number): string | undefined =>
  words.length === 0 ? undefined : words[index % words.length]

const activeSkin = (): Skin | undefined =>
  state.prefs.skin === 'off' ? undefined : resolveSkin(state.prefs.skin, state.custom)

const currentIcons = (): Icons => ICONS[state.prefs.icons]

const commit = (next: DesignState): void => {
  state = next
  clearPaletteCache()
  saveConfig({ prefs: state.prefs, custom: state.custom })
}

const savePrefs = (prefs: Prefs): void => {
  state = { ...state, prefs }
  saveConfig({ prefs: state.prefs, custom: state.custom })
}

function restoreTheme(ctx: ExtensionContext): void {
  if (ctx.mode !== 'tui') {
    return
  }

  const previous = state.prefs.previousTheme

  if (previous !== null && !previous.startsWith('pi-skins-')) {
    const result = ctx.ui.setTheme(previous)

    if (!result.success) {
      ctx.ui.notify(`skins: could not restore the theme "${previous}"`, 'warning')
    }
  }

  if (previous !== null) {
    savePrefs({ ...state.prefs, previousTheme: null })
  }
}

function applyTheme(ctx: ExtensionContext, skin: Skin): void {
  // RPC and print modes have no theme to switch; their tool rows still use the palette.
  if (ctx.mode !== 'tui') {
    return
  }

  if (!state.prefs.theme) {
    restoreTheme(ctx)
    return
  }

  if (state.prefs.previousTheme === null) {
    const current = ctx.ui.theme.name

    if (current === undefined || !current.startsWith('pi-skins-')) {
      savePrefs({ ...state.prefs, previousTheme: current ?? 'system' })
    }
  }

  const appearance: Appearance = isLightAppearance(ctx.ui.theme) ? 'light' : 'dark'
  writeThemes(skin)
  const result = ctx.ui.setTheme(themeName(skin, appearance))

  if (!result.success) {
    ctx.ui.notify(`skins: could not set the theme${result.error === undefined ? '' : `: ${result.error}`}`, 'warning')
  }
}

function applySpinner(ctx: ExtensionContext): void {
  if (ctx.mode !== 'tui') {
    return
  }

  const skin = activeSkin()

  if (!state.prefs.spinner || skin === undefined) {
    ctx.ui.setWorkingIndicator()
    ctx.ui.setWorkingMessage()
    return
  }

  const palette = paletteOf(skin, ctx.ui.theme)
  const frames = currentIcons().frames.map((frame, index) =>
    paint(ctx.ui.theme, index % 3 === 0 ? palette.user : palette.muted, frame),
  )

  ctx.ui.setWorkingIndicator({ frames, intervalMs: 90 })
  ctx.ui.setWorkingMessage(pickWord(skin.spinner, Math.max(0, turnCount - 1)))
}

const RIGHT_PANE_HOST = Symbol.for('pi-right-pane:host')
const RIGHT_PANE_STATUS = Symbol.for('pi-right-pane:status')

type RightPaneHostBridge = {
  isSupported(): boolean
  refresh(): void
}

function rightPaneHost(): RightPaneHostBridge | undefined {
  const host = (globalThis as Record<symbol, unknown>)[RIGHT_PANE_HOST] as Partial<RightPaneHostBridge> | undefined

  return typeof host?.isSupported === 'function' && typeof host.refresh === 'function'
    ? (host as RightPaneHostBridge)
    : undefined
}

function statusText(ctx: ExtensionContext): string | undefined {
  const skin = activeSkin()

  if (!state.prefs.status || skin === undefined) {
    return undefined
  }

  const theme = ctx.ui.theme
  const palette = paletteOf(skin, theme)
  const parts: string[] = []
  const stats: string[] = []

  if (turn.tools > 0) {
    stats.push(`${turn.tools} ${turn.tools === 1 ? 'tool' : 'tools'}`)
  }

  if (turn.added + turn.removed > 0) {
    stats.push(`+${turn.added} −${turn.removed}`)
  }

  if (turn.finished) {
    const doneWord = pickWord(skin.done, Math.max(0, turnCount - 1))
    const duration = turn.durationMs > 0 ? formatMs(turn.durationMs) : ''
    const summary = [doneWord, duration].filter((part): part is string => part !== undefined && part !== '').join(' ')

    if (summary !== '') {
      stats.push(summary)
    }
  } else if (turn.durationMs > 0) {
    stats.push(formatMs(turn.durationMs))
  }

  if (stats.length > 0) {
    parts.push(paint(theme, palette.muted, stats.join(' · ')))
  }

  if (state.prefs.speed) {
    const measured = speed.statusParts(theme)

    if (measured.length > 0) {
      parts.push(measured.join(paint(theme, palette.muted, ' · ')))
    }
  }

  return parts.length === 0 ? undefined : parts.join(paint(theme, palette.muted, ' · '))
}

function setSkinsStatus(ctx: ExtensionContext, text: string | undefined): void {
  ctx.ui.setStatus('pi-skins', undefined)

  const globals = globalThis as Record<symbol, unknown>
  const host = rightPaneHost()

  if (host !== undefined && host.isSupported()) {
    let map = globals[RIGHT_PANE_STATUS] as Map<string, string> | undefined

    if (!(map instanceof Map)) {
      map = new Map()
      globals[RIGHT_PANE_STATUS] = map
    }

    if (text === undefined || text === '') {
      map.delete('pi-skins')
    } else {
      map.set('pi-skins', text)
    }

    ctx.ui.setWidget('pi-skins', undefined)
    host.refresh()
    return
  }

  const existing = globals[RIGHT_PANE_STATUS]

  if (existing instanceof Map && existing.delete('pi-skins')) {
    host?.refresh()
  }

  ctx.ui.setWidget('pi-skins', text === undefined || text === '' ? undefined : [text], { placement: 'aboveEditor' })
}

function applyStatus(ctx: ExtensionContext): void {
  setSkinsStatus(ctx, statusText(ctx))
}

function refresh(ctx: ExtensionContext): void {
  const skin = activeSkin()

  if (skin === undefined) {
    restoreTheme(ctx)
    setSkinsStatus(ctx, undefined)

    if (ctx.mode === 'tui') {
      ctx.ui.setWorkingIndicator()
      ctx.ui.setWorkingMessage()
    }

    return
  }

  applyTheme(ctx, skin)
  applySpinner(ctx)
  applyStatus(ctx)
}

function showList(ctx: ExtensionContext): Promise<void> {
  const skin = activeSkin()
  const names = [...skinNames(state.custom), 'off']
  const current = state.prefs.skin
  const title = [
    'pi-skins',
    `now ${current === 'off' ? 'off' : (skin?.label ?? current)}`,
    `spinner ${state.prefs.spinner ? 'on' : 'off'}`,
    `speed ${state.prefs.speed ? 'on' : 'off'}`,
    `theme ${state.prefs.theme ? 'on' : 'off'}`,
    `charts ${state.prefs.charts ? 'on' : 'off'}`,
  ].join(' · ')

  return ctx.ui
    .select(title, names.map(name => (name === current ? `${name} (current)` : name)))
    .then(choice => {
      const name = choice?.replace(' (current)', '')

      if (name !== undefined && names.includes(name)) {
        commitSkin(ctx, name)
      }
    })
}

function commitSkin(ctx: ExtensionContext, name: string): void {
  const prefs = { ...state.prefs, skin: name }
  commit({ ...state, prefs })
  refresh(ctx)
  ctx.ui.notify(name === 'off' ? 'skins off' : `skin: ${name}`, 'info')
}

const HELP = [
  '/skin — pick a skin',
  '/skin <name> — switch to that skin',
  '/skin list — every skin',
  '/skin off · on — back to pi\'s own look, or skins back on',
  '/skin icons unicode|ascii',
  '/skin spinner on|off',
  '/skin status on|off',
  '/skin speed on|off',
  '/skin theme on|off',
  '/skin charts on|off',
  '/skin help — this list',
  '',
  'pi-skins draws tool rows, the spinner, one status line and Mermaid fences. Speed stats',
  'appear in that status line; `/skin speed on|off` hides or shows them. It does not',
  'redraw assistant replies or tool output: expand a row to see pi\'s own rendering.',
].join('\n')

function toggle(ctx: ExtensionContext, word: string, value: string | undefined): void {
  const on = value === 'on' ? true : value === 'off' ? false : undefined

  if (on === undefined) {
    ctx.ui.notify(`usage: /skin ${word} on|off`, 'warning')
    return
  }

  const field =
    word === 'spinner'
      ? 'spinner'
      : word === 'status'
        ? 'status'
        : word === 'speed'
          ? 'speed'
          : word === 'theme'
            ? 'theme'
            : 'charts'
  const prefs = { ...state.prefs, [field]: on }

  commit({ ...state, prefs })
  refresh(ctx)
  ctx.ui.notify(`${word} ${on ? 'on' : 'off'}`, 'info')
}

export default function skinsPi(pi: ExtensionAPI): void {
  pi.registerToolRenderer(toolRenderers({ skin: activeSkin, icons: currentIcons }))

  const transformer: MarkdownTransformer = mermaidTransformer(
    () => state.prefs.skin !== 'off' && state.prefs.charts,
    () => state.prefs.icons === 'ascii',
  )
  pi.registerMarkdownTransformer(transformer, { messageTypes: ['assistant'] })

  pi.registerTool(
    designTool({
      state: () => state,
      commit,
      refresh: () => {
        if (latest !== undefined) {
          refresh(latest)
        }
      },
    }),
  )

  pi.registerCommand('skin', {
    description: 'Pick a skin, or /skin <name | list | help | off | spinner | status | speed | theme | charts | icons>',
    getArgumentCompletions: prefix => {
      const words = [
        'list',
        'help',
        'off',
        'on',
        'icons',
        'spinner',
        'status',
        'speed',
        'theme',
        'charts',
        ...skinNames(state.custom),
      ]
      const matches = words.filter(word => word.startsWith(prefix.toLowerCase()))

      return matches.length === 0 ? null : matches.map(word => ({ value: word, label: word }))
    },
    handler: async (args, ctx) => {
      latest = ctx
      const trimmed = args.trim()
      const [head = '', value] = trimmed.toLowerCase().split(/\s+/)

      if (trimmed === '' || head === 'list') {
        await showList(ctx)
        return
      }

      if (head === 'help') {
        ctx.ui.notify(HELP, 'info')
        return
      }

      if (head === 'off') {
        commitSkin(ctx, 'off')
        return
      }

      if (head === 'on') {
        commitSkin(ctx, state.prefs.skin === 'off' ? DEFAULT_PREFS.skin : state.prefs.skin)
        return
      }

      if (head === 'icons') {
        if (value !== 'unicode' && value !== 'ascii') {
          ctx.ui.notify('usage: /skin icons unicode|ascii', 'warning')
          return
        }

        commit({ ...state, prefs: { ...state.prefs, icons: value } })
        refresh(ctx)
        ctx.ui.notify(`icons: ${value}`, 'info')
        return
      }

      if (head === 'spinner' || head === 'status' || head === 'speed' || head === 'theme' || head === 'charts') {
        toggle(ctx, head, value)
        return
      }

      if (resolveSkin(head, state.custom) !== undefined) {
        commitSkin(ctx, head)
        return
      }

      ctx.ui.notify(`unknown skin "${head}". /skin list shows them, /skin help the commands`, 'warning')
    },
  })

  pi.on('before_provider_request', () => {
    speed.beforeRequest()
  })

  pi.on('session_start', (_event, ctx) => {
    latest = ctx
    turnCount = 0
    turn = { tools: 0, added: 0, removed: 0, startedAt: 0, durationMs: 0, finished: false }
    speed.reset()
    refresh(ctx)
  })

  pi.on('message_start', (event) => {
    speed.messageStart(event.message)
  })

  pi.on('message_update', (event, ctx) => {
    latest = ctx

    if (!speed.messageUpdate(event.assistantMessageEvent)) {
      return
    }

    if (state.prefs.speed && state.prefs.status && ctx.hasUI) {
      applyStatus(ctx)
    }
  })

  pi.on('message_end', (event, ctx) => {
    latest = ctx
    speed.messageEnd(event.message)
    applyStatus(ctx)
  })

  pi.on('turn_start', (_event, ctx) => {
    latest = ctx
    turnCount++
    turn = { tools: 0, added: 0, removed: 0, startedAt: Date.now(), durationMs: 0, finished: false }
    applySpinner(ctx)
    applyStatus(ctx)
  })

  pi.on('tool_execution_end', (event, ctx) => {
    latest = ctx

    if (event.parentToolCallId !== undefined) {
      return
    }

    turn.tools++

    const details =
      typeof event.result === 'object' && event.result !== null
        ? (event.result as { details?: unknown }).details
        : undefined
    const diff =
      typeof details === 'object' && details !== null ? (details as { diff?: unknown }).diff : undefined

    if (typeof diff === 'string') {
      for (const line of diff.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) {
          turn.added++
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          turn.removed++
        }
      }
    }

    applyStatus(ctx)
  })

  pi.on('turn_end', (_event, ctx) => {
    latest = ctx
    turn.finished = true

    if (turn.startedAt > 0) {
      turn.durationMs = Date.now() - turn.startedAt
    }

    applyStatus(ctx)
  })

  pi.on('session_shutdown', (_event, ctx) => {
    setSkinsStatus(ctx, undefined)

    if (ctx.mode === 'tui') {
      ctx.ui.setWorkingIndicator()
      ctx.ui.setWorkingMessage()
    }
  })
}

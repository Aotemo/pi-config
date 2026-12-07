import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { buildCustom, resolveSkin, skinNames, SLOT_HELP } from './custom.ts'
import type { CustomSkin } from './custom.ts'
import { DEFAULT_PREFS } from './prefs.ts'
import type { Prefs } from './prefs.ts'
import { removeThemes } from './theme.ts'
import { SKINS } from './themes/index.ts'

export type DesignState = {
  prefs: Prefs
  custom: Record<string, CustomSkin>
}

export type DesignDeps = {
  state: () => DesignState
  commit: (state: DesignState) => void
  refresh: () => void
}

const action = Type.Union([
  Type.Literal('show'),
  Type.Literal('save'),
  Type.Literal('apply'),
  Type.Literal('delete'),
  Type.Literal('settings'),
])

const settingsSchema = Type.Object({
  icons: Type.Optional(Type.Union([Type.Literal('unicode'), Type.Literal('ascii')])),
  spinner: Type.Optional(Type.Boolean()),
  status: Type.Optional(Type.Boolean()),
  speed: Type.Optional(Type.Boolean()),
  theme: Type.Optional(Type.Boolean()),
  charts: Type.Optional(Type.Boolean()),
})

export function designTool(deps: DesignDeps) {
  return defineTool({
    name: 'skins_design',
    label: 'skins design',
    description: [
      'Design, change and apply skins for the pi-skins mod, which restyles this pi transcript:',
      'tool rows, the spinner, the status line and the whole pi theme. Changes show at once.',
      'Call {"action":"show"} first: it returns the current skin, every slot with what it paints,',
      'and the names in use. "save" makes or updates a skin: name (lowercase, hyphens), base',
      '(a built-in skin it starts from), palette ({slot: "#rrggbb"}, only the slots to change),',
      'spinner (gerunds, like "Brewing"), done (past tense, like "Brewed"), apply (default true).',
      '"apply" switches to a skin by name, "delete" removes a made one, "settings" switches',
      'spinner, status, speed, theme, charts (booleans) and icons ("unicode" or "ascii").',
      'Keep fg and muted readable on a dark background, and surface one small step off it.',
    ].join(' '),
    parameters: Type.Object({
      action,
      name: Type.Optional(Type.String()),
      label: Type.Optional(Type.String()),
      base: Type.Optional(Type.String()),
      palette: Type.Optional(Type.Record(Type.String(), Type.String({ pattern: '^#[0-9a-fA-F]{6}$' }))),
      spinner: Type.Optional(Type.Array(Type.String(), { maxItems: 12 })),
      done: Type.Optional(Type.Array(Type.String(), { maxItems: 12 })),
      apply: Type.Optional(Type.Boolean()),
      settings: Type.Optional(settingsSchema),
    }),

    async execute(_toolCallId, input) {
      const state = deps.state()
      const name = typeof input.name === 'string' ? input.name.trim().toLowerCase() : ''

      switch (input.action) {
        case 'show': {
          const skin = resolveSkin(state.prefs.skin, state.custom)

          return result(
            JSON.stringify(
              {
                current: state.prefs.skin,
                palette: skin?.palette ?? null,
                spinner: skin?.spinner ?? [],
                done: skin?.done ?? [],
                builtIn: SKINS.map(one => one.name),
                made: Object.keys(state.custom),
                slots: SLOT_HELP,
                settings: state.prefs,
              },
              null,
              2,
            ),
          )
        }
        case 'save': {
          const skin = buildCustom(input, state.custom[name])

          if (typeof skin === 'string') {
            return failure(skin)
          }

          const prefs = input.apply === false ? state.prefs : { ...state.prefs, skin: skin.name }
          deps.commit({ prefs, custom: { ...state.custom, [skin.name]: skin } })
          deps.refresh()

          return result(`saved ${skin.name}${input.apply === false ? '' : ' and applied it'}`)
        }
        case 'apply': {
          if (!skinNames(state.custom).includes(name)) {
            return failure(`no skin named "${name}"; show lists them`)
          }

          deps.commit({ ...state, prefs: { ...state.prefs, skin: name } })
          deps.refresh()

          return result(`applied ${name}`)
        }
        case 'delete': {
          if (state.custom[name] === undefined) {
            return failure(`"${name}" is not a made skin; built-in skins cannot be deleted`)
          }

          const custom = Object.fromEntries(Object.entries(state.custom).filter(([key]) => key !== name))
          const prefs = state.prefs.skin === name ? { ...state.prefs, skin: DEFAULT_PREFS.skin } : state.prefs
          removeThemes(name)
          deps.commit({ prefs, custom })
          deps.refresh()

          return result(`deleted ${name}`)
        }
        case 'settings': {
          const asked = input.settings ?? {}
          const flag = (value: boolean | undefined, fallback: boolean): boolean =>
            typeof value === 'boolean' ? value : fallback
          const prefs: Prefs = {
            ...state.prefs,
            icons: asked.icons ?? state.prefs.icons,
            spinner: flag(asked.spinner, state.prefs.spinner),
            status: flag(asked.status, state.prefs.status),
            speed: flag(asked.speed, state.prefs.speed),
            theme: flag(asked.theme, state.prefs.theme),
            charts: flag(asked.charts, state.prefs.charts),
          }

          deps.commit({ ...state, prefs })
          deps.refresh()

          return result(`settings: ${JSON.stringify(prefs)}`)
        }
        default:
          return failure('action must be show, save, apply, delete or settings')
      }
    },
  })
}

const result = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  details: { text },
})

const failure = (text: string) => ({
  ...result(text),
  isError: true,
})

import type {
  AgentToolResult,
  Theme,
  ToolRendererResolver,
  ToolRenderers,
} from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'

import { paint, paletteOf } from './colour.ts'
import { formatMs, oneLine, shortenPath, truncate } from './format.ts'
import { AlignedLine } from './line.ts'
import type { Icons, Kind, Skin } from './skin.ts'

const MAX_TARGET = 96

// Types for a renderer callback, from the host's own ToolRenderers shape.
type RenderContext = Parameters<NonNullable<ToolRenderers['renderCall']>>[2]
type ResultOptions = Parameters<NonNullable<ToolRenderers['renderResult']>>[1]

const KIND_OF: Readonly<Record<string, Kind>> = {
  read: 'read',
  ls: 'read',
  bash: 'run',
  powershell: 'run',
  edit: 'write',
  write: 'write',
  grep: 'search',
  find: 'search',
  webfetch: 'web',
  websearch: 'web',
}

export function kindOf(tool: string): Kind {
  if (tool.startsWith('mcp__')) {
    return 'mcp'
  }

  return KIND_OF[tool.toLowerCase()] ?? 'other'
}

export function toolLabel(tool: string): string {
  if (!tool.startsWith('mcp__')) {
    return tool
  }

  const [, server = '', ...name] = tool.split('__')

  return `${server}:${name.join('__')}`
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

export function targetOf(tool: string, args: unknown, cwd: string): string {
  const fields = asRecord(args)

  const target = ((): string => {
    switch (tool) {
      case 'bash':
      case 'powershell':
        return textOf(fields.command)
      case 'read':
      case 'edit':
      case 'write':
        return shortenPath(textOf(fields.path), cwd)
      case 'grep': {
        const where = textOf(fields.path)

        return where === '' ? textOf(fields.pattern) : `${textOf(fields.pattern)} in ${shortenPath(where, cwd)}`
      }
      case 'find': {
        const where = textOf(fields.path)

        return where === '' ? textOf(fields.pattern) : `${textOf(fields.pattern)} in ${shortenPath(where, cwd)}`
      }
      case 'ls':
        return shortenPath(textOf(fields.path), cwd) || '.'
      default:
        return Object.values(fields).map(textOf).find(value => value !== '') ?? ''
    }
  })()

  return truncate(target, MAX_TARGET)
}

type Status = 'running' | 'ok' | 'err'

function statusOf(context: RenderContext): Status {
  if (context.isError) {
    return 'err'
  }

  return context.isPartial ? 'running' : 'ok'
}

function callLine(
  tool: string,
  args: unknown,
  theme: Theme,
  context: RenderContext,
  skin: Skin,
  icons: Icons,
): Component {
  const palette = paletteOf(skin, theme)
  const status = statusOf(context)
  const kind = kindOf(tool)
  const glyph = icons[status === 'err' ? 'err' : status === 'running' ? 'running' : 'ok']
  const statusColour = status === 'err' ? palette.err : status === 'running' ? palette.muted : palette.ok
  const target = targetOf(tool, args, context.cwd)
  const targetColour = status === 'err' ? palette.err : palette.muted
  const label = toolLabel(tool)

  let left = paint(theme, statusColour, glyph)
  left += paint(theme, palette.muted, `${icons.branch} `)
  left += paint(theme, palette[kind], label)

  if (target !== '') {
    left += paint(theme, targetColour, `  ${target}`)
  }

  const duration =
    context.durationMs === undefined || context.isPartial ? '' : paint(theme, palette.muted, formatMs(context.durationMs))

  return new AlignedLine(left, duration)
}

function contentText(result: AgentToolResult<unknown>): string {
  return result.content
    .map(block => (block.type === 'text' ? block.text : ''))
    .filter(text => text !== '')
    .join('\n')
}

const linesOf = (text: string): number => (text === '' ? 0 : text.split('\n').length)

function errorLine(result: AgentToolResult<unknown>): string {
  return truncate(oneLine(contentText(result)) || 'failed', MAX_TARGET)
}

function resultLine(
  tool: string,
  result: AgentToolResult<unknown>,
  options: ResultOptions,
  theme: Theme,
  context: RenderContext,
  skin: Skin,
  icons: Icons,
  base: ToolRenderers | undefined,
): Component {
  // Expanded, the tool's own renderer has the detail: pi's diffs, syntax highlighting and
  // output paging. The skin only owns the compact row.
  if (options.expanded && base?.renderResult !== undefined) {
    return base.renderResult(result, options, theme, context)
  }

  if (options.isPartial) {
    return new AlignedLine('', '')
  }

  const palette = paletteOf(skin, theme)
  const isError = context.isError
  const text = contentText(result)

  if (isError) {
    return new AlignedLine(paint(theme, palette.err, `${icons.err} ${errorLine(result)}`), '')
  }

  let left = ''
  let right = ''

  switch (tool) {
    case 'bash':
    case 'powershell': {
      const lines = linesOf(text)
      left = paint(theme, palette.muted, `${lines} ${lines === 1 ? 'line' : 'lines'}`)
      break
    }
    case 'read': {
      const image = result.content.some(block => block.type === 'image')
      left = paint(theme, palette.muted, image ? 'image' : `${linesOf(text)} ${linesOf(text) === 1 ? 'line' : 'lines'}`)
      break
    }
    case 'edit': {
      const diff = asRecord(result.details).diff
      const lines = typeof diff === 'string' ? diff.split('\n') : []
      const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).length
      const removed = lines.filter(line => line.startsWith('-') && !line.startsWith('---')).length

      left = paint(theme, palette.muted, 'applied')

      if (added + removed > 0) {
        right = `${paint(theme, palette.ok, `+${added}`)} ${paint(theme, palette.err, `−${removed}`)}`
      }

      break
    }
    case 'write': {
      const content = asRecord(context.args).content
      const lines = linesOf(typeof content === 'string' ? content : text)
      left = paint(theme, palette.muted, `${lines} ${lines === 1 ? 'line' : 'lines'} written`)
      break
    }
    case 'grep': {
      const lines = linesOf(text)
      left = paint(theme, palette.muted, `${lines} ${lines === 1 ? 'match' : 'matches'}`)
      break
    }
    case 'find': {
      const lines = linesOf(text)
      left = paint(theme, palette.muted, `${lines} ${lines === 1 ? 'file' : 'files'}`)
      break
    }
    case 'ls': {
      const lines = linesOf(text)
      left = paint(theme, palette.muted, `${lines} ${lines === 1 ? 'entry' : 'entries'}`)
      break
    }
    default: {
      left = paint(theme, palette.muted, truncate(text, MAX_TARGET) || 'done')
      break
    }
  }

  return new AlignedLine(left, right)
}

export type RendererDeps = {
  skin: () => Skin | undefined
  icons: () => Icons
}

export function toolRenderers(deps: RendererDeps): ToolRendererResolver {
  return (tool, next) => {
    const skin = deps.skin()

    if (skin === undefined) {
      return next()
    }

    const base = next()
    const icons = deps.icons()

    return {
      ...base,
      renderCall: (args, theme, context) => callLine(tool, args, theme, context, skin, icons),
      renderResult: (result, options, theme, context) =>
        resultLine(tool, result, options, theme, context, skin, icons, base),
    }
  }
}

import type { MarkdownTransformContext, MarkdownTransformer } from '@earendil-works/pi-coding-agent'
import { visibleWidth } from '@earendil-works/pi-tui'

import { renderMermaidAscii } from './vendor/mermaid-ascii.js'

// Mermaid fences drawn as terminal art. Pi has no diagram renderer, so the block is
// replaced with monospace text before pi's Markdown renderer sees it. Streaming replies
// are left alone: a fence is only drawn once it is complete.

const MAX_LINES = 80
const MAX_CHARS = 12_000
const CACHE_LIMIT = 64

type Cached = string | null

const cache = new Map<string, Cached>()

function remember(key: string, value: Cached): Cached {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value

    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }

  cache.set(key, value)

  return value
}

function draw(source: string, width: number, ascii: boolean): string | null {
  const key = `${width}:${ascii ? 'a' : 'u'}:${source}`

  if (cache.has(key)) {
    return cache.get(key) ?? null
  }

  try {
    const art = renderMermaidAscii(source, {
      useAscii: ascii,
      paddingX: 2,
      paddingY: 1,
      colorMode: 'none',
    })

    const lines = art
      .split('\n')
      .map(line => line.replace(/\s+$/u, ''))
      .filter((line, index, all) => !(line === '' && (index === 0 || index === all.length - 1)))

    const longest = lines.reduce((most, line) => Math.max(most, visibleWidth(line)), 0)

    if (lines.length === 0 || lines.length > MAX_LINES || longest > width - 2 || art.length > MAX_CHARS) {
      return remember(key, null)
    }

    return remember(key, lines.join('\n'))
  } catch {
    return remember(key, null)
  }
}

const OPEN = /^(\s*)(`{3,}|~{3,})\s*mermaid\s*$/i
const CLOSE = /^\s*(`{3,}|~{3,})\s*$/

function transform(markdown: string, context: MarkdownTransformContext, ascii: boolean): string {
  if (context.isStreaming || context.availableWidth < 24) {
    return markdown
  }

  const lines = markdown.split('\n')
  const out: string[] = []
  let changed = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const open = OPEN.exec(line)

    if (open === null) {
      out.push(line)
      continue
    }

    const indent = open[1] ?? ''
    const fence = open[2] ?? '```'
    let end = -1

    for (let j = i + 1; j < lines.length; j++) {
      const close = CLOSE.exec(lines[j] ?? '')

      if (close !== null && close[1]?.startsWith(fence[0] ?? '`')) {
        end = j
        break
      }
    }

    if (end === -1) {
      out.push(line)
      continue
    }

    const source = lines.slice(i + 1, end).join('\n')
    const art = draw(source, context.availableWidth, ascii)

    if (art === null) {
      out.push(...lines.slice(i, end + 1))
    } else {
      out.push(`${indent}\`\`\`text`)
      out.push(...art.split('\n').map(artLine => `${indent}${artLine}`))
      out.push(`${indent}\`\`\``)
      changed = true
    }

    i = end
  }

  return changed ? out.join('\n') : markdown
}

export function mermaidTransformer(charts: () => boolean, ascii: () => boolean): MarkdownTransformer {
  return (markdown, context) => (charts() ? transform(markdown, context, ascii()) : markdown)
}

import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { Theme } from '@earendil-works/pi-coding-agent'

// Model output speed, merged from the model-speed extension. The live line uses a
// two-second sliding window and a learned chars/token ratio; the final line uses the
// provider's reported output tokens.

const TICK_MS = 120
const WINDOW_MS = 2000
const MIN_SPAN_MS = 250
const DEFAULT_CHARS_PER_TOKEN = 4
const MIN_CPT = 1.5
const MAX_CPT = 12

type Sample = { t: number; tokens: number }

type Measurement = {
  requestAt: number
  firstTokenAt?: number
  lastTokenAt?: number
  textChars: number
  thinkingChars: number
  toolChars: number
  samples: Sample[]
}

export type SpeedStat = {
  tokens: number
  ttftMs?: number
  genMs: number
}

const isAssistant = (message: unknown): message is AssistantMessage =>
  typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'assistant'

const totalChars = (m: Measurement): number => m.textChars + m.thinkingChars + m.toolChars

const fmtInt = (n: number): string =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `${Math.round(n)}`

const fmtDur = (ms: number): string => {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`
  }

  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
}

const fmtTps = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0'
  }

  return value >= 100 ? `${Math.round(value)}` : `${value.toFixed(1)}`
}

export class SpeedTracker {
  private pendingRequestAt: number | undefined
  private current: Measurement | undefined
  private last: SpeedStat | undefined
  private charsPerToken = DEFAULT_CHARS_PER_TOKEN
  private lastRenderAt = 0

  reset(): void {
    this.pendingRequestAt = undefined
    this.current = undefined
    this.last = undefined
    this.charsPerToken = DEFAULT_CHARS_PER_TOKEN
    this.lastRenderAt = 0
  }

  beforeRequest(now = Date.now()): void {
    this.pendingRequestAt = now
  }

  messageStart(message: unknown, now = Date.now()): void {
    if (!isAssistant(message)) {
      return
    }

    const requestAt =
      this.pendingRequestAt !== undefined && now - this.pendingRequestAt < 120_000
        ? this.pendingRequestAt
        : now

    this.current = {
      requestAt,
      textChars: 0,
      thinkingChars: 0,
      toolChars: 0,
      samples: [],
    }
  }

  messageUpdate(event: AssistantMessageEvent, now = Date.now()): boolean {
    const m = this.current

    if (m === undefined) {
      return false
    }

    let added = 0

    switch (event.type) {
      case 'text_delta':
        added = event.delta.length
        m.textChars += added
        break
      case 'thinking_delta':
        added = event.delta.length
        m.thinkingChars += added
        break
      case 'toolcall_delta':
        added = event.delta.length
        m.toolChars += added
        break
      default:
        return false
    }

    if (added <= 0) {
      return false
    }

    const nowAt = now
    const tokens = totalChars(m) / this.charsPerToken
    m.samples.push({ t: nowAt, tokens })

    if (m.firstTokenAt === undefined) {
      m.firstTokenAt = nowAt
    }

    m.lastTokenAt = nowAt
    this.pendingRequestAt = undefined

    if (nowAt - this.lastRenderAt < TICK_MS) {
      return false
    }

    this.lastRenderAt = nowAt

    return true
  }

  messageEnd(message: unknown, now = Date.now()): SpeedStat | undefined {
    if (!isAssistant(message)) {
      return undefined
    }

    const m = this.current

    if (m === undefined) {
      return undefined
    }

    this.current = undefined

    const usageTokens = message.usage?.output ?? 0
    const genMs = m.firstTokenAt === undefined ? 0 : now - m.firstTokenAt
    const chars = totalChars(m)

    if (usageTokens > 0 && chars > 0) {
      const observed = chars / usageTokens
      this.charsPerToken = Math.min(MAX_CPT, Math.max(MIN_CPT, this.charsPerToken * 0.8 + observed * 0.2))
    }

    const stat: SpeedStat = {
      tokens: usageTokens > 0 ? usageTokens : Math.round(chars / this.charsPerToken),
      ...(m.firstTokenAt === undefined ? {} : { ttftMs: m.firstTokenAt - m.requestAt }),
      genMs,
    }

    const aborted = message.stopReason === 'aborted' || message.stopReason === 'error'

    this.last = aborted || chars === 0 || genMs <= 0 ? undefined : stat

    return stat
  }

  statusParts(theme: Theme, now = Date.now()): string[] {
    const m = this.current

    if (m !== undefined) {
      if (m.firstTokenAt === undefined) {
        return [
          theme.fg('dim', '↯ ') + theme.fg('muted', `waiting ${fmtDur(now - m.requestAt)}`),
        ]
      }

      const rate = this.liveRate(m, now)

      return [
        theme.fg('success', `↯ ${rate === undefined ? '…' : fmtTps(rate)}`) + theme.fg('dim', ' t/s'),
        theme.fg('muted', `~${fmtInt(totalChars(m) / this.charsPerToken)} tok`),
      ]
    }

    const stat = this.last

    if (stat === undefined || stat.tokens <= 0 || stat.genMs <= 0) {
      return []
    }

    const tps = (stat.tokens / stat.genMs) * 1000

    return [
      theme.fg('success', `↯ ${fmtTps(tps)}`) + theme.fg('dim', ' t/s'),
      theme.fg('muted', `${fmtInt(stat.tokens)} tok`),
    ]
  }

  private liveRate(m: Measurement, now: number): number | undefined {
    if (m.firstTokenAt === undefined) {
      return undefined
    }

    const cutoff = now - WINDOW_MS

    while (m.samples.length > 2) {
      const second = m.samples[1]

      if (second === undefined || second.t >= cutoff) {
        break
      }

      m.samples.shift()
    }

    const first = m.samples[0]
    const last = m.samples[m.samples.length - 1]

    if (first !== undefined && last !== undefined) {
      const span = last.t - first.t

      if (span >= MIN_SPAN_MS) {
        return ((last.tokens - first.tokens) / span) * 1000
      }
    }

    const elapsed = now - m.firstTokenAt

    if (elapsed < MIN_SPAN_MS) {
      return undefined
    }

    return (totalChars(m) / this.charsPerToken / elapsed) * 1000
  }
}

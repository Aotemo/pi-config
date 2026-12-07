export const oneLine = (text: string): string =>
  (text.split('\n', 1)[0] ?? '').replace(/\s+/g, ' ').trim()

const slashed = (path: string): string => path.replace(/\\/g, '/')

export function shortenPath(path: string, cwd: string): string {
  const full = slashed(path)
  const root = slashed(cwd).replace(/\/+$/, '')

  if (root === '' || !full.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return path
  }

  return full.slice(root.length + 1)
}

export function formatMs(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`
  }

  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`
  }

  const seconds = Math.round(ms / 1000)

  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function truncate(text: string, max: number): string {
  const line = oneLine(text)

  return line.length <= max ? line : `${line.slice(0, Math.max(0, max - 1))}…`
}

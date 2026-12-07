import type { Component } from '@earendil-works/pi-tui'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'

// One line with its facts flush right, built from already-styled strings.
export class AlignedLine implements Component {
  private readonly left: string
  private readonly right: string

  constructor(left: string, right: string) {
    this.left = left
    this.right = right
  }

  invalidate(): void {
    // The strings are rebuilt whenever the row is re-created.
  }

  render(width: number): readonly string[] {
    const right = this.right
    const rightWidth = right === '' ? 0 : visibleWidth(right)
    const room = Math.max(1, width - rightWidth - (rightWidth === 0 ? 0 : 1))
    const left = truncateToWidth(this.left, room)
    const gap = Math.max(rightWidth === 0 ? 0 : 1, width - visibleWidth(left) - rightWidth)

    return [truncateToWidth(left + ' '.repeat(gap) + right, width)]
  }
}

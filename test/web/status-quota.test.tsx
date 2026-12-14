import { expect, test } from 'bun:test'
import { createRef } from 'react'
import { LimitsPop } from '../../web/src/components/LimitsPop.tsx'
import { board, payload, renderInBoard } from './support/board.tsx'
import { byId, findAll, type Node } from './support/markup.ts'

const text = (node: Node): string => (node.kind === 'text' ? node.text : node.children.map(text).join(''))
const now = Date.now()
const render = (reset: number, observedAt = now - 60_000) =>
  renderInBoard(
    <LimitsPop anchor={createRef<HTMLButtonElement>()} unified />,
    board({
      data: payload({
        codexLimits: [
          {
            profile: 'default',
            observedAt,
            stale: false,
            windows: [{ minutes: 10080, usedPercentage: 85, resetsAt: reset }],
          },
        ],
      }),
      ui: { limitsOpen: true },
    }),
  )

test('status panel defaults to remaining and has a Codex disclosure without absent providers', () => {
  const panel = byId(render(now + 28 * 3_600_000), 'limits-content')
  expect(text(panel)).toContain('Remaining')
  expect(text(panel)).toContain('15%')
  const rows = findAll([panel], el => el.attrs.get('class') === 'quota-provider')
  expect(rows.map(el => el.attrs.get('data-provider'))).toEqual(['codex'])
  expect(findAll(rows, el => el.attrs.get('class') === 'quota-row')).toHaveLength(1)
  expect(text(panel)).toContain('Week')
  expect(findAll(rows, el => el.attrs.get('role') === 'tooltip')).toHaveLength(1)
})

test('elapsed or stale Codex quota displays waiting without a percentage', () => {
  for (const panel of [render(now - 1), render(now + 3600000, now - 3600000)]) {
    const content = text(byId(panel, 'limits-content'))
    expect(content).toContain('Waiting for updated data')
    expect(content).not.toContain('15%')
    expect(content).not.toContain('85%')
  }
})

test('only the unified panel keeps a partially used Gemini window at its reset', () => {
  const agyLimits = {
    source: 'statusline' as const,
    observedAt: now - 60_000,
    stale: false,
    windows: [
      { id: 'gemini-weekly', label: '7d', minutes: 10080, usedPercentage: 80, resetsAt: now - 1, expired: false },
    ],
  }
  for (const unified of [true, false]) {
    const panel = byId(
      renderInBoard(
        <LimitsPop anchor={createRef<HTMLButtonElement>()} unified={unified} />,
        board({ data: payload({ agyLimits }), ui: { limitsOpen: true } }),
      ),
      'limits-content',
    )
    expect(text(panel).includes('Reset time passed. Waiting for updated data.')).toBe(unified)
    expect(text(panel)).not.toContain('80%')
    expect(text(panel)).not.toContain('20%')
  }
})

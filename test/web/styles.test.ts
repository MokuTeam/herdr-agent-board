// The stylesheets are upstream's own at the newest merge ported, rule for rule: web/styles/*.css
// against web/*.css there, comments aside (ours name the TS files). The setup list's rules live in
// a sheet of their own here (styles/setup.css, Task 31d): upstream's app.css carries them inline.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { oldSource } from './support/old-app.ts'

/** The newest upstream merge whose stylesheets are ported (#53-#58 changed app.css; the others are #45's still). */
const STYLES_REF = 'b2c5afa'
const SHEETS = ['app.css', 'menu.css', 'launch.css', 'questions.css', 'terminal.css', 'helpers.css']
const ROOT = join(import.meta.dir, '..', '..')

/** The rules of a sheet, line by line, without comments and blank lines. */
const rules = (css: string): string[] =>
  css
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim() !== '')

const ours = (sheet: string) => rules(readFileSync(join(ROOT, 'web', 'styles', sheet), 'utf8'))

/** The device picker's rules in launch.css (#948), the board's own, and the upstream rule they come after. */
const DEVICE_RULES = [
  '.launch-devices button:disabled { opacity: 0.45; cursor: not-allowed; }',
  '.launch-devices .device-off { margin-left: 5px; font-size: 11px; color: var(--label-3); }',
]
const DEVICES_AFTER = '.launch-body .row input, .launch-body .row select { font-size: 13.5px; }'

/** The rules of upstream's usage pill and setup note, gone with them (#1620): the Status button has their place (#651). */
const isGone = (line: string) => /^\.(limits|setup-note|setup-dot)(?!-)/.test(line)

const isSetupRule = (line: string) => /^\.(setup-|sr-only)/.test(line)

describe(`the stylesheets are upstream’s at ${STYLES_REF}`, () => {
  for (const sheet of SHEETS)
    test(sheet, () => {
      const theirs = rules(oldSource(`web/${sheet}`, STYLES_REF))
      if (sheet === 'launch.css')
        return void expect(ours(sheet)).toEqual(
          theirs.flatMap(line => (line === DEVICES_AFTER ? [line, ...DEVICE_RULES] : [line])),
        )
      if (sheet !== 'app.css') return void expect(ours(sheet)).toEqual(theirs)
      // The setup list's rules went to setup.css, its own sheet; the rest is upstream's app.css.
      const rest = theirs
        .filter(
          line => !isSetupRule(line) && !isGone(line) && line !== '  .setup-pop { transition: opacity 160ms ease; }',
        )
        .map(line =>
          line.replace(', .setup-pop {', ' {').replace('#next-attention, .limits, .live', '#next-attention, .live'),
        )
        // A lane with sub-lanes has their grids in it too: a drop on the lane tints its own (#1308).
        .map(line => (line === '.lane.drop .lane-grid {' ? '.lane.drop > .lane-grid {' : line))
      // The card's status, its question links and the session meter are the board's own rules.
      const own = (line: string) =>
        line.startsWith('.card-status') ||
        line.startsWith('.ask-link ') ||
        line.startsWith('@container card (max-width: 230px)') ||
        line.startsWith('.session-meter')
      expect(ours(sheet).filter(line => !own(line))).toEqual(rest)
      expect(ours('setup.css').filter(isSetupRule)).toEqual(theirs.filter(line => isSetupRule(line) && !isGone(line)))
    })
})

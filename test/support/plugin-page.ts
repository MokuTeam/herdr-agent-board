// The least of the plugin whose page can be built, for the tests of an update that builds it before it
// goes in (#1554): the real check (entrypoints/page-check.ts) and bundler, and a page of one line that
// takes one value from src/core.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const REAL = ['src/entrypoints/page-check.ts', 'src/server/web-bundle.ts', 'src/server/page-parts.ts']

/** A file of src/core as the page can have it. */
export const BUILDS = "export const core = 'fine'\n"
/** One that reaches for a module the browser does not have, as #1519 made one do. */
export const BREAKS = "import { win32 } from 'node:path'\nexport const core = win32.sep\n"

/** The plugin's files put into `dir`, with `core` as the text of src/core/core.ts. */
export function putPage(dir: string, core: string): void {
  const files = {
    'src/core/core.ts': core,
    'src/core/i18n/strings.ts': 'export const STRINGS = { en: {}, ru: {} }\n',
    'web/src/i18n/texts.ts': 'export const STRINGS = {}\n',
    'web/src/main.tsx': "import { core } from '../../src/core/core.ts'\nconsole.log(core)\n",
    'web/src/theme.ts': "console.log('theme')\n",
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  for (const name of REAL) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    copyFileSync(join(ROOT, name), join(dir, name))
  }
}

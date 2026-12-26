// Builds the board's page as the web board does when it starts, and says whether it built: `bun run
// check` runs it here, an update in the new commit's copy before the board restarts on it
// (adapters/plugin-update.ts pageBuildsIn). A module the browser does not have (node:path from a file
// of src/core) passes the type check and lint, and a board started on it serves an empty page (#1554).
// The quick look's viewers are left out: one that does not build, its optional package not installed,
// leaves the page as it is.
import { join } from 'node:path'
import { createWebBundle, pageSources } from '../server/web-bundle.ts'

const said: string[] = []
const { texts, ...page } = pageSources(join(import.meta.dir, '..', '..'))
const bundle = await createWebBundle({ ...page, texts: { ...texts, lang: () => 'en' }, log: text => said.push(text) })
if (!bundle.build()) {
  console.error(said.join('\n'))
  process.exit(1)
}

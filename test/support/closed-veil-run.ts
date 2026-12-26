// The schedule's line as it is typed into a closed session (#1642), in a sandbox's own state: the
// item and the entry on stdin, the prompt on stdout.
import { promptOf } from '../../src/core/schedule-rules.ts'
import { veiledEntry } from '../../src/services/closed-veil.ts'

const { item, entry } = await Bun.stdin.json()
console.log(promptOf(veiledEntry(entry, item), Date.now()))

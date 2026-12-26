// The schedule's line as it is typed into a closed session (#1642), in a sandbox's own state: the
// item and the entry on stdin, the prompt on stdout.
import { promptOf } from '../../src/core/schedule-rules.ts'
import { veiledContinuation, veiledEntry } from '../../src/services/closed-veil.ts'
import { continuationPrompt } from '../../src/services/thread-continuation.ts'

const { item, entry, continuation } = await Bun.stdin.json()
console.log(
  continuation ? continuationPrompt(veiledContinuation(entry, item)) : promptOf(veiledEntry(entry, item), Date.now()),
)

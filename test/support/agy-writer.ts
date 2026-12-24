// agy at work on its databases, as a process of its own (test/adapters/agy-reads.test.ts, #1130):
// bun agy-writer.ts <conversation database> <conversation_summaries.db>. Adds a step and a title, which
// stay in the logs while the databases are open, prints "open", and closes them when its input ends.
import { Database } from 'bun:sqlite'

const [conversation = '', summaries = ''] = process.argv.slice(2)
const c = new Database(conversation)
const s = new Database(summaries)
c.run('INSERT INTO steps (idx, step_type, status) VALUES (3, 15, 3)')
s.run("UPDATE conversation_summaries SET title = 'Invoices, paid'")
console.log('open')
for await (const _ of Bun.stdin.stream()) {
}
c.close()
s.close()

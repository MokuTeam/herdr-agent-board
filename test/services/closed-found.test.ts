// The profile of a session whose card says none (#1642): kept for a while, and never a stale open one.
import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { dirname, join } from 'node:path'
import { configFile } from '../../src/adapters/config-file.ts'
import { profileOfKey } from '../../src/services/closed-veil.ts'
import { isolatedHome } from '../support/env.ts'

const put = (file: string, text = ''): void => {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

test('#1642 what was found is kept, and a session that went into a closed profile is closed at once', () => {
  const dir = isolatedHome()
  const own = join(dir, 'own')
  const work = join(dir, 'work')
  put(
    configFile(),
    JSON.stringify({
      profiles: [
        { id: 'own', dir: own },
        { id: 'work', dir: work, closed: true },
      ],
    }),
  )
  const moved = '1a2b3c4d-1111-4222-8333-444455556666'
  const resumed = '2b3c4d5e-1111-4222-8333-444455556666'
  const unknown = '3c4d5e6f-1111-4222-8333-444455556666'
  for (const key of [moved, resumed]) put(join(own, 'projects', 'p', `${key}.jsonl`))
  put(join(own, 'sessions', '1.json'), JSON.stringify({ sessionId: 'another' }))
  const ask = () => [moved, resumed, unknown].map(profileOfKey)
  expect(ask()).toEqual(['own', 'own', null])

  const lists = spyOn(fs, 'readdirSync')
  const reads = spyOn(fs, 'readFileSync')
  for (let i = 0; i < 5; i++) expect(ask()).toEqual(['own', 'own', null])
  const under = (calls: unknown[][], part: string) => calls.filter(c => String(c[0]).includes(part)).length
  expect(under(lists.mock.calls, 'projects')).toBe(0)
  expect(under(reads.mock.calls, 'sessions')).toBe(0)
  lists.mockRestore()
  reads.mockRestore()

  put(join(work, 'projects', 'p', `${moved}.jsonl`))
  put(join(work, 'sessions', '2.json'), JSON.stringify({ sessionId: resumed }))
  put(join(own, 'sessions', '3.json'), JSON.stringify({ sessionId: unknown }))
  expect(ask()).toEqual(['work', 'work', 'own'])
})

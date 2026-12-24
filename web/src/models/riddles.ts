// The frog's riddles (#1415): one for each day from 15 to 31 December, each about the thing it is
// answered with, which then goes into the box. What is asked and said is in the string tables; here
// is what counts as an answer. Both languages count at any time, a typo counts too.

export interface Riddle {
  /** The decoration it is about, and its texts: tree.r.<toy>.* */
  toy: string
  answers: string[]
  /** Not it, but close enough for a line of its own (tree.r.<toy>.near). */
  near?: string[]
}

/** In the order they come, one a day. */
export const RIDDLES: readonly Riddle[] = [
  { toy: 'semicolon', answers: ['semicolon', 'semi colon', ';', 'точка с запятой', 'точка запятая'] },
  { toy: 'duck', answers: ['duck', 'rubber duck', 'утка', 'уточка', 'резиновая утка', 'резиновая уточка'] },
  { toy: 'node-modules', answers: ['node_modules', 'node modules', 'нод модулес', 'ноде модулес', 'нод модули'] },
  {
    toy: 'works-here',
    answers: [
      'works on my machine',
      'it works on my machine',
      'works for me',
      'works on my computer',
      'у меня работает',
      'у меня все работает',
      'а у меня работает',
      'на моей машине работает',
      'у меня на машине работает',
      'у меня локально работает',
      'локально работает',
    ],
  },
  { toy: 'coffee', answers: ['coffee', 'кофе', 'кофеин', 'caffeine', 'espresso', 'эспрессо'] },
  {
    toy: 'limit',
    answers: ['429', 'http 429', 'too many requests', 'rate limit', 'лимит', 'рейт лимит', 'четыреста двадцать девять'],
  },
  { toy: 'lgtm', answers: ['lgtm', 'лгтм', 'looks good to me'] },
  {
    toy: 'flaky',
    answers: [
      'flaky',
      'flaky test',
      'a flaky test',
      'флаки',
      'флаки тест',
      'флак',
      'мигающий тест',
      'мигающий',
      'нестабильный тест',
      'плавающий тест',
      'тест',
      'test',
    ],
  },
  {
    toy: 'temporary',
    answers: [
      'temporary fix',
      'temporary solution',
      'temporary',
      'workaround',
      'hotfix',
      'quick fix',
      'hack',
      'kludge',
      'временное решение',
      'временное',
      'костыль',
      'хотфикс',
      'заплатка',
      'времянка',
    ],
  },
  {
    toy: 'undefined',
    answers: ['undefined', 'андефайнд', 'не определено'],
    near: ['null', 'nil', 'none', 'nan', 'нулл', 'нал'],
  },
  { toy: 'floppy', answers: ['floppy', 'floppy disk', 'diskette', 'дискета', 'дискетка', 'флоппи'] },
  { toy: 'cron', answers: ['cron', 'crontab', 'cron job', 'крон', 'кронтаб', 'крон джоба', 'джоба'] },
  { toy: 'micro', answers: ['microservices', 'microservice', 'микросервисы', 'микросервис'] },
  {
    toy: 'alert',
    answers: [
      'alert',
      'alerts',
      'alarm',
      'pager',
      'monitoring',
      'notification',
      'notifications',
      'алерт',
      'алерты',
      'уведомление',
      'уведомления',
      'оповещение',
      'мониторинг',
      'сигнализация',
    ],
  },
  { toy: 'update', answers: ['update', 'updates', 'system update', 'обновление', 'обновления', 'апдейт'] },
  { toy: 'friday', answers: ['friday', 'on friday', 'пятница', 'в пятницу', 'пятницу'] },
  {
    toy: 'release',
    answers: [
      'release',
      'deploy',
      'deployment',
      'ship it',
      'merge',
      'релиз',
      'деплой',
      'выкатка',
      'выкат',
      'мерж',
      'прод',
    ],
  },
]

/** An answer without what does not matter in it: case, ё, marks, articles. */
export function plain(answer: string): string {
  const text = answer.toLowerCase().replaceAll('ё', 'е').trim()
  // One answer is a mark, and people put it in quotes.
  if (text.includes(';') && !/[\p{L}\p{N}]/u.test(text)) return ';'
  return text
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(a|an|the|это) /, '')
}

/** How many letters to change, add, drop or swap with the next one to make `b` of `a`; stops counting past `most`. */
function typos(a: string, b: string, most: number): number {
  if (Math.abs(a.length - b.length) > most) return most + 1
  let two: number[] = []
  let one = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1]
      let cost = Math.min((one[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (one[j - 1] ?? 0) + (same ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, (two[j - 2] ?? 0) + 1)
      row.push(cost)
    }
    two = one
    one = row
  }
  return one[b.length] ?? most + 1
}

/** The longer the word, the more slips it survives; a number or a word of three letters none. */
const allowed = (word: string): number => (/^\d+$/.test(word) || word.length < 4 ? 0 : word.length < 8 ? 1 : 2)

const matches = (given: string, words: readonly string[]): boolean =>
  words.some(w => {
    const word = plain(w)
    return given === word || typos(given, word, allowed(word)) <= allowed(word)
  })

export type Verdict = 'right' | 'near' | 'wrong' | 'empty'

export function judge(riddle: Riddle, answer: string): Verdict {
  const given = plain(answer)
  if (!given) return 'empty'
  // Exact near misses first: "nil" is a slip away from nothing, and "null" is not a typo of the answer.
  if (riddle.near?.some(w => plain(w) === given)) return 'near'
  return matches(given, riddle.answers) ? 'right' : 'wrong'
}

/** Four to pick from, for who has had enough of typing: the answer among three of the others, always the same. */
export function choices(riddle: Riddle): string[] {
  const at = RIDDLES.indexOf(riddle)
  const others = [3, 7, 12].map(step => RIDDLES[(at + step) % RIDDLES.length]?.toy ?? '')
  others.splice(at % 4, 0, riddle.toy)
  return others
}

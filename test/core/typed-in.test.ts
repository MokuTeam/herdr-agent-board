import { expect, test } from 'bun:test'
import { boxHolds, holdsFor, namesImage } from '../../src/core/typed-in.ts'

const PNG = '/home/me/uploads/2026-12-17/113401-screenshot-153400.png'
const sent = `look at this\n\nFile:\n${PNG}`

test('a message names a picture by a path with a folder and a picture extension', () => {
  expect(namesImage(sent)).toBe(true)
  expect(namesImage('Files:\nC:\\Users\\me\\uploads\\shot.JPG\nC:\\Users\\me\\uploads\\b.pdf')).toBe(true)
  expect(namesImage('see /tmp/photo.webp now')).toBe(true)
  expect(namesImage('the screenshot.png is attached')).toBe(false)
  expect(namesImage('Files:\n/home/me/uploads/report.pdf')).toBe(false)
  expect(namesImage('plain words')).toBe(false)
  expect(namesImage(undefined)).toBe(false)
})

test('an empty box holds nothing of it', () => {
  expect(boxHolds('', sent)).toBe('empty')
  expect(boxHolds(' \n ', sent)).toBe('empty')
})

test('Claude Code turned the path into a mark, the rest of the text is all there, and nothing else: whole', () => {
  // As the board's own message looked in the owner's prompt: the mark first, the files label last.
  expect(boxHolds('[Image #5]look at this\n\n  File:', sent)).toBe('whole')
  expect(boxHolds(`look at this\n\nFile:\n${PNG}`, sent)).toBe('whole')
  expect(boxHolds('look at this\n\nFile:\n[Image #5]', sent)).toBe('whole')
})

test("the box holds more than the message: not the board's text, left alone", () => {
  expect(boxHolds('my own note [Image #5]look at this\n\n  File:', sent)).toBe('other')
  expect(boxHolds('[Image #5]look at this\n\n  File: and my own words', sent)).toBe('other')
  // A user's draft that only shares the files label with a message of pictures alone.
  expect(boxHolds('File:', `File:\n${PNG}`)).toBe('other')
})

test('other paths, a slash in a word and Windows paths do not hide the text', () => {
  const text = `fix src/app.ts and/or lib\\x.ts in C:\\Users\\Me\\work\n\nFiles:\nC:\\Users\\Me\\uploads\\shot.png`
  expect(boxHolds('[Image #1]fix src/app.ts and/or lib\\x.ts in C:\\Users\\Me\\work\n\nFiles:', text)).toBe('whole')
  // A picture the box did not turn into a mark stays as its path.
  expect(boxHolds(text, text)).toBe('whole')
})

test('Russian text and a label in Russian', () => {
  const text = `посмотри на это\n\nФайл:\n${PNG}`
  expect(boxHolds('[Image #5]посмотри на это\n\n  Файл:', text)).toBe('whole')
  expect(boxHolds('[Image #5]посмотри на э', text)).toBe('part')
})

test('a pane that wraps lines anywhere does not hide the text', () => {
  const long = `${'word '.repeat(30)}end of it\n\nFile:\n${PNG}`
  const wrapped = `[Image #2]${'word '.repeat(30)}en\n  d of it\n\n  File:`
  expect(boxHolds(wrapped, long)).toBe('whole')
})

test('a pasted-text chip stands for a long message, and only when it is all that is there', () => {
  const long = `${'x'.repeat(3000)}\n${PNG}`
  expect(boxHolds('[Pasted text #1 +12 lines]', long)).toBe('whole')
  expect(boxHolds('[Pasted text #1 +12 lines][Image #2]', long)).toBe('whole')
  expect(boxHolds('[Pasted text #1 +12 lines] and my own words', long)).toBe('other')
  // A chip of the user's own, a short message: not this message.
  expect(boxHolds('[Pasted text #1 +12 lines]', sent)).toBe('other')
})

test('only pictures sent: their marks are all there is to see', () => {
  expect(boxHolds('[Image #3]', PNG)).toBe('whole')
  expect(boxHolds('[Image #3] and a thought', PNG)).toBe('other')
  expect(boxHolds('something typed by hand', PNG)).toBe('other')
})

test('the mark came first and the words are still on their way: part', () => {
  expect(boxHolds('[Image #5]', sent)).toBe('part')
  expect(boxHolds('[Image #5]look at th', sent)).toBe('part')
  expect(boxHolds('look at this', `look at this and ${'more '.repeat(20)}\n${PNG}`)).toBe('part')
})

test('other text in the box is not the message, and too little of it is not the start of it', () => {
  expect(boxHolds('half a thought of my own', sent)).toBe('other')
  expect(boxHolds('[Image #1]half a thought of my own', sent)).toBe('other')
  expect(boxHolds('lo', sent)).toBe('other')
})

test("a screenshot the user pasted into the box is not the message's: more pictures than it names", () => {
  // The message names one picture; the box holds two marks and its words.
  expect(boxHolds('[Image #4][Image #5]look at this\n\n  File:', sent)).toBe('other')
  expect(boxHolds('[Image #4][Image #5]', sent)).toBe('other')
  expect(boxHolds('[Image #4][Image #5]', PNG)).toBe('other')
  // As many marks as pictures named is what the message looks like.
  expect(boxHolds('[Image #5]look at this\n\n  File:', sent)).toBe('whole')
})

test("a chip of the user's own: not for a short message, and one at most", () => {
  const long = `${'x'.repeat(3000)}\n${PNG}`
  expect(boxHolds('[Pasted text #1 +3 lines][Pasted text #2 +9 lines]', long)).toBe('other')
  expect(boxHolds('[Pasted text #1 +3 lines][Image #2]', sent)).toBe('other')
})

test('a long token with many slashes, and a long box of unclosed marks, are not slow', () => {
  const heavy = `${'/a'.repeat(2000)}/x.pn\n${PNG}`
  const marks = '[Image #1'.repeat(2000)
  const start = performance.now()
  expect(namesImage(heavy)).toBe(true)
  expect(boxHolds(`[Image #1]${'/a'.repeat(2000)}/x.pn`, heavy)).toBe('whole')
  expect(boxHolds(marks, sent)).toBe('other')
  expect(boxHolds('A'.repeat(10_000), `${'A'.repeat(10_000)}\n${PNG}`)).toBe('part')
  expect(performance.now() - start).toBeLessThan(500)
})

test('the same message looked at again and again is taken apart once', () => {
  const look = holdsFor(sent)
  expect(look('')).toBe('empty')
  expect(look('[Image #5]look at this\n\n  File:')).toBe('whole')
  expect(look('[Image #5]look at th')).toBe('part')
  expect(look('another thought altogether')).toBe('other')
})

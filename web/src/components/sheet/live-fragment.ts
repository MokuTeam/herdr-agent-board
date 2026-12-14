// The draft contains only manual edits until the recognizer returns its final text.
export type Fragment = { start: number; end: number; partial: string }
export function displayed(text: string, fragment: Fragment) {
  return text.slice(0, fragment.start) + fragment.partial + text.slice(fragment.end)
}

export function editFragment(text: string, span: Fragment, value: string, caret: number) {
  const before = displayed(text, span)
  let prefix = 0
  while (prefix < caret && prefix < before.length && before[prefix] === value[prefix]) prefix++
  let suffix = 0
  while (
    suffix < value.length - caret &&
    suffix < before.length - prefix &&
    before[before.length - 1 - suffix] === value[value.length - 1 - suffix]
  )
    suffix++
  const from = span.start,
    to = from + span.partial.length
  const stop = before.length - suffix
  const input = value.slice(prefix, value.length - suffix)
  if (stop <= from) {
    const shift = value.length - before.length
    return {
      text: text.slice(0, prefix) + input + text.slice(stop),
      span: { ...span, start: span.start + shift, end: span.end + shift },
      caret,
    }
  }
  const delta = span.end - to
  if (prefix >= to) return { text: text.slice(0, prefix + delta) + input + text.slice(stop + delta), span, caret }
  // A manual edit touching provisional text lives next to the recognition range.
  // Never let a later hypothesis erase the user's keystrokes or the original selection.
  const start = Math.min(prefix, from)
  const right = Math.max(stop, to) + delta
  return {
    text: text.slice(0, start) + text.slice(from, span.end) + input + text.slice(right),
    span: { ...span, start, end: start + span.end - from },
    caret: start + span.partial.length + input.length,
  }
}

type Direction = HTMLTextAreaElement['selectionDirection']
export function mapSelection(
  span: Fragment,
  next: string,
  start: number,
  end: number,
  direction: Direction,
): [number, number, Direction] {
  const edge = span.start + span.partial.length
  const map = (position: number) => {
    if (position >= edge) return position + next.length - span.partial.length
    return Math.min(position, span.start + next.length)
  }
  return [map(start), map(end), direction]
}

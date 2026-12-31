// The message box across sessions (web/app.js openSheet, saveDraft, the composer's submit and
// deliver, the discard button, the thread's Retry and Edit): the text stays with its session as a
// draft (models/drafts.ts) through a close, a switch to another session or a reload; the files
// belong to the session they were added for. A send leaves the box at once for the foot of the
// thread (the session's outbox, models/outbox.ts), goes out once and carries the draft's id; the
// draft stays stored until the session has the message, and one not sent stays at the foot with
// Retry and Edit. The page's state and effects come in as `deps`.
//
// Before a message's words go the message it answers (the strip over the box, kept with the draft) and
// the reactions the session was not told of (core/message-front.ts). The page writes these lines, so what
// it sent and what the transcript shows are the same text; the ids of the reactions go along, and the
// board marks them told once the session has the message.
import { frontLines, isCommand, type Said, withFront } from '../../../src/core/message-front.ts'
import { type MessageReaction, toTell } from '../../../src/core/message-reactions.ts'
import type { Item, Translator } from '../../../src/core/types.ts'
import { type Asked, askedKey, askedOf, replyTarget, typed } from './asked.ts'
import { type Attachment, canSubmit, isUploading, sentText, uploadedPaths } from './composer.ts'
import type { Draft, DraftBook } from './drafts.ts'
import {
  KEEP_SENT_MS,
  NODE_KEEP_SENT_MS,
  newestAt,
  type OutState,
  type ShownThread,
  sentKey,
  unsettled,
} from './outbox.ts'
import { draftKey, sameTarget } from './sheet.ts'

/** `code: 'stale'`: herdr says a dialog holds the session, its screen shows none (#164). */
export type SendResult = { ok: true } | { ok: false; error: string; code?: string }

/** One of the board's messages at the foot of its session's thread. */
export interface OutboxEntry {
  /** The id of the draft it was sent from: the request's id, and the bubble's. */
  id: string
  target?: Item
  text: string
  /** The lines before its words: the reactions told with it, the message it answers. */
  front?: string | undefined
  /** The message it answers: "Edit" puts it back over the box. */
  reply?: Said | undefined
  /** The reactions told with it, by id. */
  told?: readonly string[] | undefined
  /** The paths of its uploaded files. */
  files: string[]
  /** Those files as the box had them: "Edit" puts them back. */
  attached: readonly Attachment[]
  /** The message as the server types it: what stands before the text, the text, then "Files:" and their paths. */
  full: string
  /** The words it goes by in the transcript (outbox.ts sentKey). */
  key: string
  /** The newest moment the thread knew of when it was sent (outbox.ts newestAt). */
  after: number
  state: OutState
  /** Why it was not sent ('' when the server did not say). */
  error: string
  /** Not sent because herdr says a dialog holds the session, which its screen does not show: "Send anyway". */
  anyway?: boolean | undefined
  /** When the session took it (0 until then). */
  sentAt: number
  /** The question it answers from the panel's block (#1633): the board refuses it once that changed. */
  asked?: Asked | undefined
  /** The board refused it as for another question than the one up: sent again, it is refused again. */
  refused?: boolean | undefined
}

/** What became of the answer to a question: on its way, taken, or not sent ('' when nothing said why). */
export type AnswerState = { state: 'sending' | 'sent' } | { state: 'failed'; error: string }

export interface ComposerPage {
  /** Snapshot at selection, used only to bind a new draft. */
  selected?: Item | undefined
  /** The open session's key, null once the sheet closed. */
  open: string | null
  /** The box's text. */
  text: string
  /** The message the box answers (the strip over it). */
  reply?: Said | null | undefined
  files: readonly Attachment[]
  canMutate: boolean
  /** The open session's detail as read so far (null until it came): its turns and its queue. */
  detail: ShownThread | null
  /** The owner's reactions in the open session's thread. */
  reactions?: readonly MessageReaction[] | undefined
  item(key: string): Item | undefined
  t: Translator
}

export interface ComposerDeps {
  drafts: DraftBook
  /** The page as of now. */
  page(): ComposerPage
  setText(text: string): void
  setReply?(reply: Said | null): void
  /** Drops the box's files, previews and all. */
  clearFiles(): void
  /** Empties the box's files but keeps their previews: the message's bubble and "Edit" keep them. */
  releaseFiles(): void
  /** "Edit": a message's files back into the box (the ones not there already). */
  restoreFiles(files: readonly Attachment[]): void
  /** A preview neither a message nor the box shows any more. */
  revoke(url: string): void
  /** The sessions with a message on its way changed. */
  sending(keys: ReadonlySet<string>): void
  /** The board's messages changed: the thread's foot is drawn anew. */
  changed(): void
  /** A message goes out to the open session: its thread goes to its foot, where the bubble is. */
  foot(): void
  toast(text: string, error?: boolean): void
  busy(key: string, label: string | null): void
  /** POST /api/session/<key>/message (useSessionActions.act). */
  post(key: string, body: Record<string, unknown>): Promise<SendResult>
  /** The session's detail again: the reply shows in the conversation. */
  reload(key: string): void
  focus(): void
  later(run: () => void, ms: number): void
  now(): number
}

export interface ComposerSession {
  /** The sheet opened `key` (again), or closed (null); `compose`: the box takes the focus. */
  opened(key: string | null, compose: boolean): void
  input(text: string): void
  /** The box answers this message from now on; null: none. */
  reply(to: Said | null): void
  send(): Promise<void>
  /**
   * The open session's question answered from its block (#1633): a message of its own, the box and
   * its draft left as they are. One per question. Null: not taken (another message of the session
   * is on its way, or an answer to this question is already here), and the caller keeps the text.
   */
  say(text: string, asked: Asked): Promise<void> | null
  answer(key: string, asked: Asked): AnswerState | null
  /**
   * The board's cards changed: an answer taken is forgotten once its card stops showing that question,
   * and a refused one goes into the block of the other question its card shows by then.
   */
  cards(): void
  discard(): void
  /**
   * The board's messages the thread of `key` shows at its foot now, the sheet open on `open` with
   * its `detail` as read so far.
   */
  waiting(key: string | null, open: string | null, detail: ShownThread | null): readonly OutboxEntry[]
  /** The ones the open session's thread has now (or that waited long enough) go for good. */
  settle(): void
  /** A message not sent goes again; `anyway`: past herdr's dialog its screen does not show (#164). */
  retry(id: string, anyway?: boolean): Promise<void>
  /** A message not sent goes back into the box, files and all, to change or drop. */
  edit(id: string): void
  /**
   * Whether any session has a message on its way or not sent. One of a session that left the board
   * (`onBoard`) counts only with files: nothing shows it any more, and its text is stored as a draft.
   */
  unsent(onBoard: (key: string) => boolean): boolean
}

/** A message sent: the conversation is read again a little later, with the reply on its way. */
export const RELOAD_AFTER_SEND_MS = 800
/** A message sent and still unseen in the transcript by then goes all the same (outbox.ts KEEP_SENT_MS). */
export const REDRAW_AFTER_SEND_MS = 31_000
/** The same for a session of another device (outbox.ts NODE_KEEP_SENT_MS). */
export const NODE_REDRAW_AFTER_SEND_MS = NODE_KEEP_SENT_MS + 1000
/** "Write" opens the sheet, then the box takes the focus. */
export const COMPOSE_FOCUS_MS = 50

const sameSaid = (a: Said | null | undefined, b: Said | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.role === b.role && a.at === b.at && a.text === b.text)

export function composerSession(deps: ComposerDeps): ComposerSession {
  const { drafts } = deps
  let draft: Draft | null = null // as last saved
  let identity: string | null = null // the session it is saved under
  let target: Item | undefined // also owns the files through a close
  let open: string | null = null // the session open as of the last opening
  let onTheirWay: ReadonlySet<string> = new Set()
  const outbox = new Map<string, readonly OutboxEntry[]>() // session -> the board's messages its thread does not show yet
  // The questions a session took an answer to, kept after the bubble is gone.
  const answered = new Map<string, { owner: Item; asked: Asked }>()
  const told = new Set<string>() // the reactions told by messages the sessions took, until the detail says so too
  const answerId = (owner: Item, asked: Asked): string => `${replyTarget(owner)}\n${askedKey(asked)}`

  function save(text: string): void {
    const key = open && identity
    if (!key) return
    // An empty box after a send keeps the message's own draft until the session has it.
    const reply = deps.page().reply ?? null
    if (draft ? draft.text === text && sameSaid(draft.reply, reply) : !text && !reply) return
    draft = drafts.save(key, text, reply)
  }

  /** What goes before the words of a message to the open session now; a command goes alone. */
  function frontFor(key: string, text: string, reply: Said | null): Pick<OutboxEntry, 'front' | 'reply' | 'told'> {
    if (isCommand(text)) return {}
    const { reactions = [], t } = deps.page()
    const { reacted, ids } = toTell(reactions, new Set([...told, ...entries(key).flatMap(e => e.told ?? [])]))
    const front = frontLines(reacted, reply, t.lang)
    return { ...(front && { front }), ...(reply && { reply }), ...(ids.length && { told: ids }) }
  }

  function mark(key: string, on: boolean): void {
    const next = new Set(onTheirWay)
    if (on) next.add(key)
    else next.delete(key)
    onTheirWay = next
    deps.sending(next)
  }

  const entries = (key: string): readonly OutboxEntry[] => outbox.get(key) ?? []
  const find = (key: string, id: string): OutboxEntry | undefined => entries(key).find(e => e.id === id)
  function put(key: string, list: readonly OutboxEntry[]): void {
    if (list.length) outbox.set(key, list)
    else outbox.delete(key)
  }
  /** The message `id` of `key` with `fields` changed (one gone already stays gone). */
  const patch = (key: string, id: string, fields: Partial<OutboxEntry>): void =>
    put(
      key,
      entries(key).map(e => (e.id === id ? { ...e, ...fields } : e)),
    )

  /** What the thread of `key` shows of its outbox: the open session's settles against its detail. */
  function shown(key: string, openKey: string | null, detail: ShownThread | null): readonly OutboxEntry[] {
    const list = entries(key)
    const keep = deps.page().item(key)?.device ? NODE_KEEP_SENT_MS : KEEP_SENT_MS
    return openKey === key ? unsettled(list, detail ?? {}, deps.now(), keep) : list
  }

  /** A message gone for good: its previews, unless the box shows them again. */
  function forget(e: OutboxEntry): void {
    const files = deps.page().files
    for (const a of e.attached) if (a.url && !files.some(f => f.id === a.id)) deps.revoke(a.url)
  }

  function edit(id: string) {
    const page = deps.page()
    const key = page.open
    const entry = key ? find(key, id) : undefined
    if (!key || !entry || (entry.target && (!target || !sameTarget(target, entry.target)))) return
    put(
      key,
      entries(key).filter(e => e !== entry),
    )
    const text = page.text.trim() ? `${entry.text}\n${page.text}` : entry.text
    deps.setText(text)
    if (entry.reply && !page.reply) deps.setReply?.(entry.reply)
    deps.restoreFiles(entry.attached)
    save(text)
    deps.changed()
    deps.focus()
  }

  /** Send one of the board's messages (again); its bubble says how it goes. */
  async function deliver(key: string, id: string, anyway = false): Promise<void> {
    patch(key, id, { state: 'sending', error: '', anyway: undefined, refused: undefined })
    const entry = find(key, id)
    if (!entry) return
    const page = deps.page()
    const it = page.item(key)
    mark(key, true)
    deps.changed()
    if (page.open === key) deps.foot()
    if (it?.sleeping) deps.busy(key, page.t('busy.waking'))
    const r: SendResult = it
      ? await deps.post(key, {
          text: withFront(entry.front ?? '', entry.text),
          files: entry.files,
          session: it.session ?? null,
          requestId: id,
          ...(anyway && { anyway: true }),
          ...(entry.asked && { asked: entry.asked }),
          ...(entry.told && { reactions: entry.told }),
        })
      : { ok: false, error: page.t('detail.missing') }
    mark(key, false)
    deps.busy(key, null)
    const { t, open: openNow } = deps.page()
    // While the thread is on show, the bubble says it.
    const onShow = openNow === key
    if (r.ok && it) {
      drafts.clear(draftKey(it), id)
      // A command went without the message the box answers: that one stays, its draft with it.
      if (onShow && deps.page().reply) save(deps.page().text)
      for (const id of entry.told ?? []) told.add(id)
      if (entry.asked) answered.set(answerId(it, entry.asked), { owner: it, asked: entry.asked })
      patch(key, id, { state: 'sent', sentAt: deps.now() })
      // A pane with no Claude session has no transcript to show it in.
      if (!it.session)
        put(
          key,
          entries(key).filter(e => e.id !== id),
        )
      if (!onShow || !it.session) deps.toast(sentText(it.name, entry.files.length, t))
      deps.later(() => {
        if (deps.page().open === key) deps.reload(key)
      }, RELOAD_AFTER_SEND_MS)
      // Still unseen in the transcript by then, it goes all the same.
      deps.later(
        () => {
          if (deps.page().open === key) deps.changed()
        },
        it.device ? NODE_REDRAW_AFTER_SEND_MS : REDRAW_AFTER_SEND_MS,
      )
    } else {
      const error = r.ok ? '' : r.error
      patch(key, id, {
        state: 'failed',
        error,
        anyway: !r.ok && r.code === 'stale' ? true : undefined,
        refused: !r.ok && r.code === 'asked' ? true : undefined,
      })
      if (onShow && it?.closed && !r.ok && r.code === 'file') {
        edit(id)
        deps.toast(error, true)
      } else if (!onShow) deps.toast(error, true)
    }
    // The card may show the other question already.
    giveBack()
    deps.changed()
  }

  /**
   * A refused answer stays at the foot, where Edit has it, until its card shows another question:
   * then its text goes into that block. True: one did.
   */
  function giveBack(): boolean {
    let gave = false
    for (const [key, list] of outbox) {
      const it = deps.page().item(key)
      if (it?.attention !== 'question') continue
      for (const e of list) {
        if (!e.refused || !e.asked || askedKey(askedOf(it)) === askedKey(e.asked)) continue
        if (!e.target || !sameTarget(it, e.target)) continue
        const owner = replyTarget(it)
        const now = typed.get(owner)?.text
        typed.set(owner, { of: askedKey(e.asked), text: now ? `${e.text}\n${now}` : e.text })
        put(
          key,
          entries(key).filter(x => x.id !== e.id),
        )
        gave = true
      }
    }
    return gave
  }

  function answerOf(key: string, asked: Asked): AnswerState | null {
    const owner = deps.page().item(key)
    if (!owner) return null
    const of = answerId(owner, asked)
    const entry = entries(key).find(e => e.asked && e.target && answerId(e.target, e.asked) === of)
    if (entry) return entry.state === 'failed' ? { state: 'failed', error: entry.error } : { state: entry.state }
    return answered.has(of) ? { state: 'sent' } : null
  }

  return {
    opened(key, compose) {
      const page = deps.page()
      if (key === null) {
        if (open) save(page.text)
        open = null
        return
      }
      // Files belong to the session they were added for, never to the next one; the same one
      // opened again keeps them.
      const it = page.selected ?? page.item(key)
      if ((!target || !it || !sameTarget(target, it)) && page.files.length) {
        deps.clearFiles()
        deps.toast(page.t('toast.attachDropped'))
      }
      if (open && open !== key) save(page.text)
      target = it
      open = key
      identity = draftKey(it) || key
      draft = drafts.read(draftKey(it))
      // A message on its way, or not sent, is in the thread: not in the box as well.
      if (draft && entries(key).some(e => e.id === draft?.id)) draft = null
      deps.setText(draft?.text ?? '')
      deps.setReply?.(draft?.reply ?? null)
      if (compose) deps.later(deps.focus, COMPOSE_FOCUS_MS)
    },

    input(text) {
      deps.setText(text)
      save(text)
    },

    reply(to) {
      deps.setReply?.(to)
      save(deps.page().text)
      deps.focus()
    },

    async send() {
      const page = deps.page()
      const { open: key, t } = page
      const text = page.text.trim()
      const files = uploadedPaths(page.files)
      const sending = !!key && onTheirWay.has(key)
      if (!canSubmit({ canMutate: page.canMutate, key, sending, text, files, uploading: isUploading(page.files) }))
        return
      const it = key ? page.item(key) : undefined
      if (!key || open !== key || !it || !target || !sameTarget(target, it)) return
      save(page.text)
      // The draft stays stored until the session has the message: a reload before that keeps it.
      const request = draft ?? drafts.save(draftKey(it), page.text, page.reply)
      if (!request) return
      const label = `${t('msg.files', { n: files.length })}:`
      const before = frontFor(key, text, page.reply ?? null)
      const said = withFront(before.front ?? '', text)
      // It leaves the box for the foot of the thread at once, written as the server types it.
      const entry: OutboxEntry = {
        target: it,
        id: request.id,
        text,
        ...before,
        files,
        attached: page.files.filter(a => a.status === 'done'),
        full: [said, files.length ? `${label}\n${files.join('\n')}` : ''].filter(Boolean).join('\n\n'),
        key: sentKey(said, label),
        after: newestAt(page.detail) || deps.now() - 60_000,
        state: 'sending',
        error: '',
        sentAt: 0,
      }
      put(key, [...entries(key), entry])
      draft = null
      deps.setText('')
      if (before.reply) deps.setReply?.(null)
      deps.releaseFiles() // the bubble and "Edit" keep them
      return deliver(key, entry.id)
    },

    say(words, asked) {
      const page = deps.page()
      const key = page.open
      const text = words.trim()
      const live = key && page.item(key)
      if (
        !page.canMutate ||
        !key ||
        key !== open ||
        !text ||
        onTheirWay.has(key) ||
        !live ||
        !target ||
        !sameTarget(target, live) ||
        answerOf(key, asked)
      )
        return null
      const id = `answer-${deps.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      const before = frontFor(key, text, null)
      const said = withFront(before.front ?? '', text)
      const entry: OutboxEntry = {
        target,
        id,
        text,
        ...before,
        files: [],
        attached: [],
        full: said,
        key: sentKey(said, `${page.t('msg.files', { n: 0 })}:`),
        after: newestAt(page.detail) || deps.now() - 60_000,
        state: 'sending',
        error: '',
        sentAt: 0,
        asked,
      }
      put(key, [...entries(key), entry])
      return deliver(key, id)
    },

    answer: answerOf,

    cards() {
      let forgot = false
      for (const [of, { owner, asked }] of answered) {
        const key = owner.key
        const it = deps.page().item(key)
        if (it && !sameTarget(owner, it)) continue
        if (it?.attention === 'question' && askedKey(askedOf(it)) === askedKey(asked)) continue
        answered.delete(of)
        // Its bubble may still be at the foot: it no longer stands for an answer.
        put(
          key,
          entries(key).map(e =>
            e.state === 'sent' && e.asked && e.target && answerId(e.target, e.asked) === of
              ? { ...e, asked: undefined }
              : e,
          ),
        )
        forgot = true
      }
      const gave = giveBack()
      if (forgot || gave) deps.changed()
    },

    discard() {
      if (open && onTheirWay.has(open)) return
      drafts.clear(identity)
      draft = null
      deps.setText('')
      deps.setReply?.(null)
      deps.clearFiles()
      deps.focus()
    },

    waiting: (key, open, detail) => {
      if (!key) return []
      const list = shown(key, open, detail)
      return key === open ? list.filter(e => !e.target || (target && sameTarget(target, e.target))) : list
    },

    settle() {
      const { open: key, detail } = deps.page()
      if (!key) return
      const list = entries(key)
      const left = shown(key, key, detail)
      if (left.length === list.length) return
      for (const e of list) if (!left.includes(e)) forget(e)
      put(key, left)
      deps.changed()
    },

    async retry(id, anyway = false) {
      const page = deps.page()
      const key = page.open
      const entry = key && find(key, id)
      if (!key || !entry || (entry.target && (!target || !sameTarget(target, entry.target)))) return
      const live = page.item(key)
      if (page.canMutate && live && target && sameTarget(target, live) && !onTheirWay.has(key))
        return deliver(key, id, anyway)
    },

    edit,

    unsent: onBoard =>
      [...outbox].some(([key, list]) => list.some(e => e.state !== 'sent' && (e.files.length > 0 || onBoard(key)))),
  }
}

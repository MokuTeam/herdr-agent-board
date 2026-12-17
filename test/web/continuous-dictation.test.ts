import { expect, test } from 'bun:test'
import { DICTATION_BYTES } from '../../src/core/dictation.ts'
import { recordingTime } from '../../web/src/components/sheet/Dictation.tsx'
import { startLiveAudio } from '../../web/src/components/sheet/live-audio.ts'

test('elapsed minutes and hours do not wrap at a decoder boundary', () => {
  expect([59, 60, 3599, 3600, 43201].map(recordingTime)).toEqual(['0:59', '1:00', '59:59', '1:00:00', '12:00:01'])
})

for (const stream of [true, false]) {
  test(`one microphone, ordered ${stream ? 'PCM' : 'WAV'} segments through silence until Stop (#1306)`, async () => {
    const keys = ['navigator', 'AudioContext', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'] as const
    const saved = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key))
    let stops = 0
    const node = {
      disconnect() {},
      connect() {},
      onaudioprocess: null as ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null,
    }
    class Context {
      async close() {}
      async resume() {}
      createMediaStreamSource() {
        return node
      }
      createScriptProcessor() {
        return node
      }
      createAnalyser() {
        return { getFloatTimeDomainData() {} }
      }
    }
    const ids = new Set<string>()
    let bytes = 0,
      seq = 0,
      total = 0
    const words = ['первая', '', 'последняя']
    const send = async (_url: string, init: RequestInit) => {
      const h = new Headers(init.headers)
      if (h.has('x-board-dictation-cancel')) return Response.json({})
      expect(h.get('content-type')).toBe(stream ? 'audio/pcm' : 'audio/wav')
      const id = h.get('x-board-dictation-id') ?? ''
      expect(id).not.toBe('')
      if (!seq) expect(ids.has(id)).toBe(false)
      ids.add(id)
      const size = (init.body as ArrayBuffer).byteLength
      if (stream) {
        expect(h.get('x-board-dictation-seq')).toBe(String(seq++))
        expect(size).toBeLessThanOrEqual(65536)
      } else {
        expect(new DataView(init.body as ArrayBuffer).getUint32(40, true)).toBe(size - 44)
      }
      bytes += size - (stream ? 0 : 44)
      expect(bytes).toBeLessThanOrEqual(DICTATION_BYTES - 44)
      if (stream && h.get('x-board-dictation-final') !== '1') return Response.json({ text: '…' })
      total += bytes
      bytes = seq = 0
      const text = words.shift()
      return text ? Response.json({ text }) : Response.json({ error: 'empty' }, { status: 422 })
    }
    const track = Object.assign(new EventTarget(), {
      stop() {
        stops++
      },
    })
    const values = [
      { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
      Context,
      () => 1,
      () => {},
      send,
    ]
    keys.forEach((key, i) => {
      Object.defineProperty(globalThis, key, { configurable: true, value: values[i] })
    })
    const finals: string[] = []
    const errors: string[] = []
    const open = () =>
      startLiveAudio(
        { 'x-board': '1' },
        {
          level() {},
          state() {},
          text: (value, final) => {
            if (final) finals.push(value)
          },
          fail: (error, recovered) => errors.push(`${error} ${recovered}`),
        },
        stream,
      )
    let audio = open()
    try {
      await Bun.sleep(0)
      const block = new Float32Array(2048).fill(0.5)
      for (let i = 0; i < 500; i++) {
        node.onaudioprocess?.({ inputBuffer: { getChannelData: () => block } })
        if (i % 40 === 39) await Bun.sleep(0)
      }
      await Bun.sleep(0)
      expect(errors).toEqual([])
      expect(stops).toBe(0)
      expect(finals).toEqual([])
      expect(ids.size).toBeGreaterThanOrEqual(2)
      audio.stop()
      await Bun.sleep(0)
      expect(finals).toEqual(['первая последняя'])
      expect(stops).toBe(1)
      expect(total).toBe(500 * 2048 * 2)
      expect(ids.size).toBe(3)

      // An interrupted device must not discard minutes of speech. Leave the last
      // complete segment available even if a later request has not returned.
      words.push('сохранить')
      audio = open()
      await Bun.sleep(0)
      const quiet = new Float32Array(2048)
      for (let i = 0; i < 125; i++) node.onaudioprocess?.({ inputBuffer: { getChannelData: () => quiet } })
      await Bun.sleep(0)
      expect(audio.transcript()).toBe('сохранить')
      track.dispatchEvent(new Event('ended'))
      expect(errors).toEqual(['device сохранить'])
      expect(stops).toBe(2)
      expect(finals).toEqual(['первая последняя'])
    } finally {
      audio.cancel()
      keys.forEach((key, i) => {
        const desc = saved[i]
        if (desc) Object.defineProperty(globalThis, key, desc)
        else Reflect.deleteProperty(globalThis, key)
      })
    }
  })
}

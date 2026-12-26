import { DICTATION_PATH, DICTATION_RATE, DICTATION_TIMEOUT_MS } from '../../../../src/core/dictation.ts'

type Failure = 'device' | 'engine' | 'timeout' | 'busy' | 'empty' | 'denied'

// Keep the microphone open across decoder boundaries. Prefer a quiet frame after
// 16 s, but leave headroom under the 30 s limit even during uninterrupted speech.
const MAX_SAMPLES = 28 * DICTATION_RATE

function encode(chunks: Int16Array[], stream: boolean): ArrayBuffer {
  const offset = stream ? 0 : 44
  const bytes = chunks.reduce((n, chunk) => n + chunk.byteLength, offset)
  const buffer = new ArrayBuffer(bytes)
  const data = new Int16Array(buffer, offset)
  let index = 0
  for (const chunk of chunks) {
    data.set(chunk, index)
    index += chunk.length
  }
  if (stream) return buffer
  const view = new DataView(buffer)
  for (const [at, text] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ] as const)
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  for (const [at, n] of [
    [4, bytes - 8],
    [16, 16],
    [24, DICTATION_RATE],
    [28, DICTATION_RATE * 2],
    [40, bytes - 44],
  ] as const)
    view.setUint32(at, n, true)
  for (const [at, n] of [
    [20, 1],
    [22, 1],
    [32, 2],
    [34, 16],
  ] as const)
    view.setUint16(at, n, true)
  return buffer
}

export function startLiveAudio(
  headers: Record<string, string>,
  events: {
    level: (value: number, seconds: number) => void
    state: (phase: 'recording' | 'recognizing') => void
    text: (value: string, final: boolean) => void
    fail: (error: Failure, recovered: string) => void
  },
  stream: boolean,
) {
  const request = new AbortController()
  let microphone: MediaStream | undefined
  let context: AudioContext | undefined
  let capture: ScriptProcessorNode | undefined
  let frame = 0
  let stopped = false
  let id = crypto.randomUUID()
  let seq = 0
  let samplesInSegment = 0
  let queued = 0
  let complete = ''
  let visible = ''
  let hypothesis = ''
  const identity = () => ({ ...headers, 'x-board-dictation-id': id })
  let sending = false
  const queue: Int16Array[] = []
  let deadline = setTimeout(() => fail('timeout'), 15000)
  const closed = () => request.signal.aborted

  function release() {
    cancelAnimationFrame(frame)
    if (capture) {
      capture.onaudioprocess = null
      capture.disconnect()
      capture = undefined
    }
    for (const track of microphone?.getTracks() ?? []) track.stop()
    microphone = undefined
    void context?.close().catch(() => undefined)
    context = undefined
  }

  function cancel() {
    if (closed()) return
    clearTimeout(deadline)
    request.abort()
    release()
    queue.length = 0
    if (seq)
      void fetch(DICTATION_PATH, {
        method: 'POST',
        redirect: 'error',
        keepalive: true,
        headers: { ...identity(), 'x-board-dictation-cancel': '1' },
      }).catch(() => undefined)
  }

  function fail(error: Failure) {
    if (closed()) return
    cancel()
    events.fail(error, visible)
  }

  // Zero-length blocks delimit segments. Audio keeps arriving while the previous
  // final is in flight. One pump owns all requests, including the final on Stop.
  async function pump() {
    if (sending || closed()) return
    sending = true
    try {
      while (!closed() && queue.length) {
        const boundary = queue.findIndex(chunk => !chunk.length)
        if (!stream && boundary < 0) break
        const final = !stream || boundary === 0
        const count = stream ? Math.min(12, boundary < 0 ? queue.length : boundary) : boundary
        const body = encode(queue.splice(0, count), stream)
        queued -= (body.byteLength - (stream ? 0 : 44)) / 2
        if (final) queue.shift()
        const order = seq++
        deadline = setTimeout(() => fail('timeout'), stream ? 15000 : DICTATION_TIMEOUT_MS + 5000)
        const response = await fetch(DICTATION_PATH, {
          method: 'POST',
          redirect: 'error',
          signal: request.signal,
          body,
          headers: {
            ...identity(),
            'content-type': stream ? 'audio/pcm' : 'audio/wav',
            ...(stream && {
              'x-board-dictation-seq': String(order),
              'x-board-dictation-final': final ? '1' : '0',
            }),
          },
        })
        const result = await response.json()
        clearTimeout(deadline)
        if (closed()) return
        // A silent segment is normal, including a long pause at the very end.
        const silent = final && response.status === 422 && result.error === 'empty'
        if (!silent && (!response.ok || typeof result.text !== 'string'))
          return fail(result.error === 'busy' || result.error === 'timeout' ? result.error : 'engine')
        const text = silent ? '' : result.text.trim()
        if (!final && text === hypothesis) continue
        hypothesis = final ? '' : text
        visible = text && complete ? `${complete} ${text}` : complete || text
        if (final) {
          complete = visible
          seq = 0
          id = crypto.randomUUID()
        }
        if (!stopped || queue.length) events.text(visible, false)
      }
      if (!closed() && stopped) {
        if (!complete) return fail('empty')
        cancel()
        events.text(complete, true)
      }
    } catch {
      fail('engine')
    } finally {
      sending = false
    }
  }

  function stop() {
    if (stopped || closed()) return
    stopped = true
    release()
    if (samplesInSegment) queue.push(new Int16Array(0))
    events.state('recognizing')
    void pump()
  }

  async function begin() {
    try {
      const ctx = new AudioContext({ sampleRate: DICTATION_RATE })
      context = ctx
      const input = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
      if (closed()) {
        for (const track of input.getTracks()) track.stop()
        return
      }
      microphone = input
      await ctx.resume()
      if (closed()) return
      for (const track of input.getTracks())
        track.addEventListener(
          'ended',
          () => {
            if (!stopped) fail('device')
          },
          { once: true },
        )
      const source = ctx.createMediaStreamSource(input)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      source.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const start = performance.now()
      let peak = 0
      function draw() {
        if (stopped || closed()) return
        analyser.getFloatTimeDomainData(samples)
        let power = 0
        for (const value of samples) power += value * value
        peak = Math.max(peak * 0.91, Math.min(1, Math.sqrt(power / samples.length) * 8))
        events.level(peak, Math.floor((performance.now() - start) / 1000))
        frame = requestAnimationFrame(draw)
      }
      // Only a silent output is connected. Never play the captured microphone back.
      capture = ctx.createScriptProcessor(2048, 1, 1)
      capture.onaudioprocess = e => {
        if (stopped || closed()) return
        const data = e.inputBuffer.getChannelData(0)
        // Bound backlog on a stalled or persistently slower-than-realtime Mac.
        queued += data.length
        if (queued > DICTATION_RATE * 95) return fail('timeout')
        const pcm = Int16Array.from(data, x => Math.min(1, Math.max(-1, x)) * 32767)
        queue.push(pcm)
        samplesInSegment += pcm.length
        if (
          samplesInSegment >= MAX_SAMPLES ||
          (samplesInSegment >= 16 * DICTATION_RATE && pcm.every(x => Math.abs(x) < 400))
        ) {
          queue.push(new Int16Array(0))
          samplesInSegment = 0
        }
        void pump()
      }
      source.connect(capture)
      capture.connect(ctx.destination)
      clearTimeout(deadline)
      events.state('recording')
      draw()
    } catch (error) {
      fail(error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : 'device')
    }
  }
  // Install the cancellation handle before even a synchronous device error.
  queueMicrotask(() => {
    if (!closed()) void begin()
  })
  return { cancel, stop, transcript: () => visible }
}

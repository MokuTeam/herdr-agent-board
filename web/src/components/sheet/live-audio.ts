import { DICTATION_PATH, DICTATION_RATE, DICTATION_RECORD_MS } from '../../../../src/core/dictation.ts'

type Failure = 'device' | 'engine' | 'timeout' | 'busy' | 'empty' | 'denied'

export function startLiveAudio(
  headers: Record<string, string>,
  events: {
    level: (value: number, seconds: number) => void
    state: (phase: 'recording' | 'recognizing') => void
    text: (value: string, final: boolean) => void
    fail: (error: Failure) => void
  },
) {
  const request = new AbortController()
  let microphone: MediaStream | undefined
  let context: AudioContext | undefined
  let capture: ScriptProcessorNode | undefined
  let frame = 0
  let stopped = false
  let seq = 0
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
        headers: { ...headers, 'x-board-dictation-cancel': '1' },
      }).catch(() => undefined)
  }

  function fail(error: Failure) {
    if (closed()) return
    cancel()
    events.fail(error)
  }

  async function pump() {
    if (sending || closed()) return
    sending = true
    try {
      while (!closed() && (queue.length || stopped)) {
        const final = queue.length === 0
        const batch = queue.splice(0, 12)
        const pcm = new Int16Array(batch.reduce((n, x) => n + x.length, 0))
        let offset = 0
        for (const chunk of batch) {
          pcm.set(chunk, offset)
          offset += chunk.length
        }
        const response = await fetch(DICTATION_PATH, {
          method: 'POST',
          redirect: 'error',
          signal: request.signal,
          body: pcm.buffer,
          headers: {
            ...headers,
            'content-type': 'audio/pcm',
            'x-board-dictation-seq': String(seq++),
            'x-board-dictation-final': final ? '1' : '0',
          },
        })
        const result = await response.json()
        if (closed()) return
        if (!response.ok || typeof result.text !== 'string')
          return fail(result.error === 'busy' || result.error === 'empty' ? result.error : 'engine')
        if (final) {
          seq = 0
          cancel()
        }
        events.text(result.text, final)
        if (final) return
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
    clearTimeout(deadline)
    if (!seq && !queue.length) return fail('empty')
    deadline = setTimeout(() => fail('timeout'), 15000)
    events.state('recognizing')
    void pump()
  }

  async function begin() {
    try {
      const ctx = new AudioContext({ sampleRate: DICTATION_RATE })
      context = ctx
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
      if (closed()) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      microphone = stream
      await ctx.resume()
      if (closed()) return
      for (const track of stream.getTracks())
        track.addEventListener(
          'ended',
          () => {
            if (!stopped) fail('device')
          },
          { once: true },
        )
      const source = ctx.createMediaStreamSource(stream)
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
        queue.push(Int16Array.from(data, x => Math.min(1, Math.max(-1, x)) * 32767))
        void pump()
      }
      source.connect(capture)
      capture.connect(ctx.destination)
      clearTimeout(deadline)
      deadline = setTimeout(stop, DICTATION_RECORD_MS)
      events.state('recording')
      draw()
    } catch (error) {
      fail(error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : 'device')
    }
  }
  void begin()
  return { cancel, stop }
}

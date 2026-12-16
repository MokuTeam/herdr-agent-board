export const DICTATION_PATH = '/api/local-dictation'
export const DICTATION_RATE = 16_000
// GigaAM's short-form decoder accepts at most 30 seconds. Leave room for recorder timing jitter.
export const DICTATION_RECORD_MS = 28_000
export const DICTATION_BYTES = 44 + 30 * DICTATION_RATE * 2
export const DICTATION_TIMEOUT_MS = 90_000

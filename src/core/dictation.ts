export const DICTATION_PATH = '/api/local-dictation'
export const DICTATION_RATE = 16_000
// The limit applies to one decoder instance, never to the microphone.
export const DICTATION_BYTES = 44 + 30 * DICTATION_RATE * 2
export const DICTATION_TIMEOUT_MS = 90_000

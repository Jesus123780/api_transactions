/**
 * Structured JSON logger with recursive redaction of sensitive keys.
 * Never pass raw provider payloads, tokens or personal data as messages.
 */
type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const SENSITIVE = /(authorization|password|secret|token|signature|checksum|private|cvc|cvv|card|number|email|assertion|key|cookie)/i

export const redact = (value: unknown, depth = 0): unknown => {
  if (depth > 6) return '[depth]'
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1))
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? '[redacted]' : redact(v, depth + 1)
    return out
  }
  return value
}

export interface Logger {
  debug: (msg: string, data?: Record<string, unknown>) => void
  info: (msg: string, data?: Record<string, unknown>) => void
  warn: (msg: string, data?: Record<string, unknown>) => void
  error: (msg: string, data?: Record<string, unknown>) => void
}

export const createLogger = (level: Level = 'info', sink: (line: string) => void = l => { process.stdout.write(l + '\n') }): Logger => {
  const write = (lvl: Level, msg: string, data?: Record<string, unknown>): void => {
    if (ORDER[lvl] < ORDER[level]) return
    sink(JSON.stringify({ t: new Date().toISOString(), level: lvl, msg, ...(data !== undefined ? (redact(data) as object) : {}) }))
  }
  return {
    debug: (m, d) => { write('debug', m, d) },
    info: (m, d) => { write('info', m, d) },
    warn: (m, d) => { write('warn', m, d) },
    error: (m, d) => { write('error', m, d) }
  }
}

export const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

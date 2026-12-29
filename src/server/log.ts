import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 5 * 1024 * 1024
const FILES = 3

export type LogFields = Record<string, string | number | boolean | null | undefined>
export type Log = (level: 'info' | 'warn' | 'error', event: string, fields?: LogFields) => void

/** Fields carry keys, ids, states and T3 errors. Never text of the user or of an agent. */
export function createLog(home: string): Log {
  const file = join(home, 'logs', 'server.log')
  mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 })
  return (level, event, fields = {}) => {
    const values = Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => ` ${key}=${JSON.stringify(value)}`)
    rotate(file)
    appendFileSync(file, `${new Date().toISOString()} ${level} ${event}${values.join('')}\n`, { mode: 0o600 })
  }
}

function rotate(file: string): void {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
  if (size < MAX_BYTES) return
  for (let index = FILES - 1; index > 0; index--) {
    const from = index === 1 ? file : `${file}.${index - 1}`
    if (statSync(from, { throwIfNoEntry: false })) renameSync(from, `${file}.${index}`)
  }
}

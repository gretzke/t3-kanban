import { localTime, parseTime } from '../src/shared/time.ts'
import { Failure } from './api.ts'

export const incompleteStart = 'Enter the complete start date and time.'

export function isStartError(error: unknown): error is Failure {
  return error instanceof Failure && [400, 409].includes(error.status) && /\b(start time|startAt)\b/i.test(error.message)
}

export function startInput(instant: string | null) {
  return instant ? localTime(new Date(instant)).slice(0, 16) : ''
}

// Compare the displayed minutes before parsing. A repeated hour can denote two instants,
// and an existing start can also include seconds that the control does not show.
export function startChange(value: string, initial = '', now = Date.now()) {
  if (value === initial) return {}
  if (!value) return { startAt: null }
  if (/^\d{5,}-/.test(value)) return { error: 'Use four digits for the year.' }
  const time = parseTime(value)
  if (!time) return { error: 'This time does not exist. Check the date and the clock change.' }
  if (time.getTime() <= now) return { error: 'The start time must be in the future.' }
  return { startAt: time.toISOString() }
}

interface StartEdit {
  original: string | null
  // The text of the original when the sheet opened. The time zone of the device can change after that.
  initial: string
  live: string | null
  uncertain: boolean
  badInput: boolean
}

// Only the Remove button sends null. A retry of the original wall time must keep
// the exact instant, including any seconds and the offset of a repeated hour.
export function editStart(value: string, { original, initial, live, uncertain, badInput }: StartEdit, now = Date.now()) {
  if (badInput || !value) return { error: incompleteStart }
  if (original && value === initial && (uncertain || live !== original)) {
    if (Date.parse(original) <= now) return { error: 'The start time must be in the future.' }
    return { startAt: original }
  }
  return startChange(value, initial, now)
}

export const locale = 'en-GB'

export function formatDate(date: Date, format: 'date' | 'time' | 'short' | 'full' | 'exact') {
  return date.toLocaleString(locale, {
    ...(format === 'time' ? {} : { day: 'numeric', month: 'short' }),
    ...(format === 'short' || format === 'time' ? {} : { year: 'numeric' }),
    ...(format === 'date' ? {} : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    ...(format === 'exact' ? { second: date.getSeconds() ? '2-digit' : undefined, timeZoneName: 'shortOffset' } : {}),
  })
}

export function shortStart(instant: string, now: Date) {
  const date = new Date(instant)
  if (date.toDateString() === now.toDateString()) return 'Today ' + formatDate(date, 'time')

  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const nextDay = date.toDateString() === tomorrow.toDateString()
  const sameYear = date.getFullYear() === now.getFullYear()
  if (nextDay && sameYear) return 'Tomorrow ' + formatDate(date, 'time')

  return (nextDay ? 'Tomorrow, ' : '') + formatDate(date, sameYear ? 'short' : 'full')
}

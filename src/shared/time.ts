/** Times as text, for the server, the command and the web app. */

const TIME = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{3}))?)?(Z|[+-]\d\d:\d\d)?$/
const MINUTE_MS = 60_000

/** Null if the text is no valid date and time. Without an offset it is the local time of this device. */
export function parseTime(text: string): Date | null {
  const match = TIME.exec(text)
  if (!match) return null
  const [year, month, day, hours, minutes, seconds, milliseconds] = match.slice(1, 8).map((part) => Number(part ?? 0))
  const parts = [year!, month! - 1, day!, hours!, minutes!, seconds!, milliseconds!] as const
  const time = match[8] === undefined ? localDate(parts) : dateWithOffset(parts, match[8])
  return time && /^\d{4}-/.test(time.toISOString()) ? time : null
}

type Parts = readonly [number, number, number, number, number, number, number]

/** The clock never shows a time that a clock change skips, so its parts are different. Of a double hour it is the first one. */
function localDate([year, month, day, ...clock]: Parts): Date | null {
  // No clock change is near noon, so the date is set before the time.
  const time = new Date(2000, 0, 1, 12)
  time.setFullYear(year, month, day)
  time.setHours(...clock)
  const shown = [
    time.getFullYear(),
    time.getMonth(),
    time.getDate(),
    time.getHours(),
    time.getMinutes(),
    time.getSeconds(),
    time.getMilliseconds(),
  ]
  return isSame(shown, [year, month, day, ...clock]) ? time : null
}

function dateWithOffset([year, month, day, ...clock]: Parts, offset: string): Date | null {
  const time = new Date(0)
  time.setUTCFullYear(year, month, day)
  time.setUTCHours(...clock)
  const shown = [
    time.getUTCFullYear(),
    time.getUTCMonth(),
    time.getUTCDate(),
    time.getUTCHours(),
    time.getUTCMinutes(),
    time.getUTCSeconds(),
    time.getUTCMilliseconds(),
  ]
  const minutes = offsetMinutes(offset)
  if (minutes === null || !isSame(shown, [year, month, day, ...clock])) return null
  return new Date(time.getTime() - minutes * MINUTE_MS)
}

function isSame(shown: number[], wanted: number[]): boolean {
  return shown.every((part, index) => part === wanted[index])
}

function offsetMinutes(offset: string): number | null {
  if (offset === 'Z') return 0
  const [hours, minutes] = offset.slice(1).split(':').map(Number) as [number, number]
  if (hours > 23 || minutes > 59) return null
  return (offset.startsWith('-') ? -1 : 1) * (hours * 60 + minutes)
}

/** The text ends with Z or an offset. */
export function hasOffset(text: string): boolean {
  return /(Z|[+-]\d\d:\d\d)$/.test(text)
}

/** For example 1 d, 36 h or 90 min. */
export function lengthText(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} d`
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`
}

/** The local day, for example 2030-01-04. */
export function dayOf(time: Date): string {
  return localTime(time).slice(0, 10)
}

/** Local time with its offset, for example 2030-01-04T01:00+01:00. parseTime reads it. */
export function localTime(time: Date): string {
  const two = (value: number) => String(value).padStart(2, '0')
  const date = [String(time.getFullYear()).padStart(4, '0'), two(time.getMonth() + 1), two(time.getDate())].join('-')
  const seconds = time.getSeconds() === 0 ? '' : `:${two(time.getSeconds())}`
  const offset = -time.getTimezoneOffset()
  const amount = Math.abs(offset)
  const zone = `${offset < 0 ? '-' : '+'}${two(Math.floor(amount / 60))}:${two(amount % 60)}`
  return `${date}T${two(time.getHours())}:${two(time.getMinutes())}${seconds}${zone}`
}

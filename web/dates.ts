export const locale = 'en-GB'

const day = { day: 'numeric', month: 'short' } as const
const date = { ...day, year: 'numeric' } as const
const time = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
const formats = {
  date,
  time,
  short: { ...day, ...time },
  full: { ...date, ...time },
  exact: { ...date, ...time, timeZoneName: 'shortOffset' },
} as const

// Resolve the device time zone at display time. It can change while a ticket is open.
export function formatDate(value: Date, format: keyof typeof formats) {
  const options = formats[format]
  if (format === 'exact' && value.getSeconds()) return value.toLocaleString(locale, { ...options, second: '2-digit' })
  return value.toLocaleString(locale, options)
}

export const locale = 'en-GB'

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number) => String(n).padStart(2, '0')

function zone(offset: number) {
  if (!offset) return 'GMT'
  const minutes = Math.abs(offset)
  return 'GMT' + (offset > 0 ? '-' : '+') + Math.floor(minutes / 60) + (minutes % 60 ? ':' + two(minutes % 60) : '')
}

// Resolve the device time zone at display time. It can change while a ticket is open.
export function formatDate(value: Date, format: 'date' | 'time' | 'short' | 'full' | 'exact') {
  if (Number.isNaN(value.getTime())) return 'Invalid Date'
  const time = two(value.getHours()) + ':' + two(value.getMinutes())
  if (format === 'time') return time
  const day = value.getDate() + ' ' + months[value.getMonth()]
  if (format === 'short') return day + ', ' + time
  const date = day + ' ' + value.getFullYear()
  if (format === 'date') return date
  const full = date + ', ' + time
  if (format === 'full') return full
  const seconds = value.getSeconds()
  return full + (seconds ? ':' + two(seconds) : '') + ' ' + zone(value.getTimezoneOffset())
}

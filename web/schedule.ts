import { localTime, parseTime } from '../src/shared/time.ts'

export function startInput(instant: string | null) {
  return instant ? localTime(new Date(instant)).slice(0, 16) : ''
}

// Compare the displayed minutes before parsing. A repeated hour can denote two instants,
// and an existing start can also include seconds that the control does not show.
export function startChange(value: string, initial = '', now = Date.now()) {
  if (value === initial) return {}
  if (!value) return { startAt: null }
  const time = parseTime(value)
  if (!time) return { error: 'This time does not exist. Check the date and the clock change.' }
  if (time.getTime() <= now) return { error: 'The start time must be in the future.' }
  return { startAt: time.toISOString() }
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function shortStart(instant: string, now: Date) {
  const date = new Date(instant)
  const clock = localTime(date).slice(11, 16)
  if (date.toDateString() === now.toDateString()) return 'Today ' + clock

  const tomorrow = new Date(now)
  tomorrow.setDate(now.getDate() + 1)
  const nextDay = date.toDateString() === tomorrow.toDateString()
  const sameYear = date.getFullYear() === now.getFullYear()
  if (nextDay && sameYear) return 'Tomorrow ' + clock

  const day = date.getDate() + ' ' + months[date.getMonth()]
  return (nextDay ? 'Tomorrow, ' : '') + day + (sameYear ? '' : ' ' + date.getFullYear()) + ' ' + clock
}

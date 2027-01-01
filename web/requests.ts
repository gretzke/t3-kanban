import { computed, signal } from '@preact/signals'
import { Failure, Unreachable } from './api.ts'

// A board-only refresh must not supersede an in-flight detail request or clear its error.
export function resourceRequests(onUnreachable: () => void = () => {}) {
  const latest = new Map<object, Promise<unknown>>()
  const errors = signal<ReadonlyMap<object, string>>(new Map())
  const message = computed(() => [...new Set(errors.value.values())].join(' '))

  function setError(dest: object, text?: string) {
    if (text === undefined && !errors.value.has(dest)) return
    const next = new Map(errors.value)
    if (text === undefined) next.delete(dest)
    else next.set(dest, text)
    errors.value = next
  }

  async function load<T>(
    get: Promise<T>,
    dest: { value: T | null },
    accepted?: (data: T) => void,
    { clearOn404 = true } = {},
  ) {
    latest.set(dest, get)
    try {
      const data = await get
      if (latest.get(dest) !== get) return
      dest.value = data
      accepted?.(data)
      setError(dest)
    } catch (error) {
      if (latest.get(dest) !== get) return
      if (clearOn404 && error instanceof Failure && error.status === 404) dest.value = null
      if (error instanceof Unreachable) onUnreachable()
      setError(dest, (error as Error).message)
    }
    latest.delete(dest)
  }

  function clear() {
    latest.clear()
    errors.value = new Map()
  }

  return { load, clear, errors, message }
}

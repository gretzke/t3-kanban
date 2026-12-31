import { Failure } from './api.ts'

// A board-only refresh must not supersede an in-flight detail request or clear its error.
export function resourceRequests(showError: (message: string) => void) {
  const latest = new Map<object, Promise<unknown>>()
  const errors = new Map<object, string>()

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
      errors.delete(dest)
    } catch (error) {
      if (latest.get(dest) !== get) return
      if (clearOn404 && error instanceof Failure && error.status === 404) dest.value = null
      errors.set(dest, (error as Error).message)
    }
    latest.delete(dest)
    showError([...errors.values()].join(' '))
  }

  function clear() {
    latest.clear()
    errors.clear()
    showError('')
  }

  return { load, clear }
}

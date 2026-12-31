import { computed, signal } from '@preact/signals'
import type { Settings } from '../src/shared/types.ts'

const names = { theme: 'Theme', appearance: 'Appearance', archiveDoneDays: 'Archive' }
type Field = keyof Settings

/** Keep writes in selection order, including across page and dialog changes. */
export function settingsStore(put: (change: Partial<Settings>) => Promise<Settings>, refresh: () => void) {
  const settings = signal<Settings | null>(null)
  const pending = signal<Partial<Settings>>({})
  const errors = signal<Partial<Record<Field, string>>>({})
  const dismissed = signal(false)
  const alert = computed(() => (dismissed.value ? '' : Object.values(errors.value).filter(Boolean).join(' ')))
  let queue = Promise.resolve()
  const latest = new Map<Field, Promise<void>>()

  function save<K extends Field>(field: K, value: Settings[K]) {
    pending.value = { ...pending.value, [field]: value }
    const write = queue.then(async () => {
      try {
        settings.value = await put({ [field]: value })
        errors.value = { ...errors.value, [field]: undefined }
        refresh()
      } catch (error) {
        errors.value = { ...errors.value, [field]: 'Could not save ' + names[field] + '. ' + (error as Error).message }
        dismissed.value = false
      } finally {
        if (latest.get(field) === write) {
          latest.delete(field)
          const next = { ...pending.value }
          delete next[field]
          pending.value = next
        }
      }
    })
    latest.set(field, write)
    queue = write
    return write
  }

  function dismiss() {
    dismissed.value = true
  }

  return { settings, pending, errors, alert, save, dismiss }
}

import { computed, signal } from '@preact/signals'
import type { Settings } from '../src/shared/types.ts'

export const settingNames = { theme: 'Theme', appearance: 'Appearance', tokenSaver: 'Token saver', archiveDoneDays: 'Archive' }
type Field = keyof Settings

/** Keep writes in selection order, including across page and dialog changes. */
export function settingsStore(put: (change: Partial<Settings>) => Promise<Settings>, refresh: () => void) {
  const settings = signal<Settings | null>(null)
  const pending = signal<Partial<Settings>>({})
  const errors = signal<Partial<Record<Field, string>>>({})
  const alerts = signal<Partial<Record<Field, string>>>({})
  const alert = computed(() => Object.values(alerts.value).filter(Boolean).join(' '))
  let queue = Promise.resolve()
  const latest = new Map<Field, Promise<void>>()

  function setError(field: Field, message?: string) {
    errors.value = { ...errors.value, [field]: message }
    alerts.value = { ...alerts.value, [field]: message }
  }

  function save<K extends Field>(field: K, value: Settings[K]) {
    pending.value = { ...pending.value, [field]: value }
    const write = queue.then(async () => {
      try {
        settings.value = await put({ [field]: value })
        setError(field)
        refresh()
      } catch (error) {
        setError(field, 'Could not save ' + settingNames[field] + '. ' + (error as Error).message)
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
    alerts.value = {}
  }

  return { settings, pending, errors, alert, save, dismiss }
}

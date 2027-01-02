import { computed, signal } from '@preact/signals'
import type { AccountLimit, Settings, SettingsView, TokenSaverAuto } from '../src/shared/types.ts'

export const settingNames = {
  theme: 'Theme', appearance: 'Appearance', tokenSaver: 'Token saver', tokenSaverAuto: 'thresholds', archiveDoneDays: 'Archive',
}
type Field = keyof Settings

/** Keep writes in selection order, including across page and dialog changes. */
export function settingsStore(put: (change: Partial<Settings>) => Promise<SettingsView>, refresh: () => void) {
  const settings = signal<SettingsView | null>(null)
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

  const showTokenSaver = computed(() => settings.value?.tokenSaverState.isOn ?? false)
  const thresholds = computed(() => pending.value.tokenSaverAuto ?? settings.value?.tokenSaverAuto)

  // An invalid edit stays in the dialog. A change to the other threshold can make both valid together.
  const invalidThresholds = signal<Partial<TokenSaverAuto>>({})

  function saveThreshold(field: keyof TokenSaverAuto, value: number) {
    const current = thresholds.value
    if (!current) return
    const drafts = { ...invalidThresholds.value }
    if (thresholdError(current, field, value)) {
      invalidThresholds.value = { ...drafts, [field]: value }
      return
    }
    delete drafts[field]
    const next = { ...current, [field]: value }
    if (field !== 'urgentLeft') {
      const other = field === 'aheadOn' ? 'aheadOff' : 'aheadOn'
      const draft = drafts[other]
      if (draft !== undefined && !thresholdError(next, other, draft)) {
        next[other] = draft
        delete drafts[other]
      }
    }
    invalidThresholds.value = drafts
    return save('tokenSaverAuto', next)
  }

  function dismiss() {
    alerts.value = {}
  }

  return { settings, pending, errors, alert, save, dismiss, showTokenSaver, thresholds, invalidThresholds, saveThreshold }
}

export function thresholdError(current: TokenSaverAuto, field: keyof TokenSaverAuto, value: number): string | null {
  const min = field === 'aheadOn' ? 1 : 0
  if (!Number.isInteger(value) || value < min || value > 100) return `${min} to 100`
  if (field === 'aheadOff' && value >= current.aheadOn) return `Must be lower than ${current.aheadOn}`
  if (field === 'aheadOn' && value <= current.aheadOff) return `Must be higher than ${current.aheadOff}`
  return null
}

const resetTime = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })

export function limitText(account: AccountLimit): string[] {
  if (account.status === 'none') return ['No weekly limit']
  if (account.status === 'missing') return ['No current value']
  return [`${Math.round(account.used!)}% used`, `${Math.round(account.elapsed!)}% of week`, resetTime.format(new Date(account.resetsAt!))]
}

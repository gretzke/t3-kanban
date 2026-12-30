import { useRef, useState } from 'preact/hooks'
import { APPEARANCE_CHOICES, THEME_CHOICES, THEMES } from '../src/shared/theme.ts'
import type { Settings } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { act, loadError, reconnect, settings } from './state.ts'

const labels = { ...THEMES, t3: 'Same as T3 Code', system: 'System', light: 'Light', dark: 'Dark' }

export function ThemeSettings({ close }: { close: () => void }) {
  const values = settings.value
  const [error, setError] = useState('')
  const [pending, setPending] = useState<Partial<Settings>>({})
  const writes = useRef(Promise.resolve())
  function save(change: Partial<Settings>) {
    // Arrow keys can select the next option before the last request finishes.
    setPending((current) => ({ ...current, ...change }))
    const write = writes.current.then(async () => {
      setError('')
      await act(
        () => api.saveSettings(change),
        undefined,
        (e) => setError(e.message),
      )
      if (writes.current === write) setPending({})
    })
    writes.current = write
  }
  return (
    <Sheet title="Settings" close={close}>
      {values ? (
        <div class="theme-settings">
          {(['theme', 'appearance'] as const).map((field) => {
            const choices = field === 'theme' ? THEME_CHOICES : APPEARANCE_CHOICES
            return (
              <label key={field}>
                {field === 'theme' ? 'Theme' : 'Appearance'}
                <select
                  value={pending[field] ?? values[field]}
                  onChange={(e) => save({ [field]: e.currentTarget.value })}
                >
                  {choices.map((value) => <option value={value}>{labels[value]}</option>)}
                </select>
                <Icon name="down" size={16} />
              </label>
            )
          })}
          {error && <p class="error" role="alert">{error}</p>}
        </div>
      ) : loadError.value ? (
        <div role="alert">{loadError.value} <button onClick={reconnect}>Retry</button></div>
      ) : (
        <p role="status">Loading…</p>
      )}
    </Sheet>
  )
}

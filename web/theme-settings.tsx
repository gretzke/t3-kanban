import { APPEARANCE_CHOICES, THEME_CHOICES, THEMES } from '../src/shared/theme.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { loadError, preferences, reconnect } from './state.ts'

const labels = { ...THEMES, t3: 'Same as T3 Code', system: 'System', light: 'Light', dark: 'Dark' }

export function ThemeSettings({ close }: { close: () => void }) {
  const values = preferences.settings.value
  const pending = preferences.pending.value
  const errors = preferences.errors.value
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
                  onChange={(e) => void preferences.save(field, choices[e.currentTarget.selectedIndex]!)}
                >
                  {choices.map((value) => <option value={value}>{labels[value]}</option>)}
                </select>
                <Icon name="down" size={16} />
              </label>
            )
          })}
          {errors.theme && <p class="error" role="alert">{errors.theme}</p>}
          {errors.appearance && <p class="error" role="alert">{errors.appearance}</p>}
        </div>
      ) : loadError.value ? (
        <div class="load-error" role="alert">{loadError.value} <button onClick={reconnect}>Retry</button></div>
      ) : (
        <p role="status">Loading…</p>
      )}
    </Sheet>
  )
}

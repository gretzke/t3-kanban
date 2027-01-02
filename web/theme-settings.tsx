import { APPEARANCE_CHOICES, THEME_CHOICES, THEMES } from '../src/shared/theme.ts'
import { TOKEN_SAVER_CHOICES } from '../src/shared/types.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { settingNames } from './settings.ts'
import { loadError, preferences, reconnect } from './state.ts'

const labels = { ...THEMES, t3: 'Same as T3 Code', system: 'System', light: 'Light', dark: 'Dark', off: 'Off', on: 'On' }
const rows = [
  { field: 'theme', choices: THEME_CHOICES },
  { field: 'appearance', choices: APPEARANCE_CHOICES },
  { field: 'tokenSaver', choices: TOKEN_SAVER_CHOICES },
] as const

export function ThemeSettings({ close }: { close: () => void }) {
  const values = preferences.settings.value
  const pending = preferences.pending.value
  const errors = preferences.errors.value
  return (
    <Sheet title="Settings" close={close}>
      {values ? (
        <div class="theme-settings">
          {rows.map(({ field, choices }) => (
            <div key={field}>
              <label>
                {settingNames[field]}
                <select
                  value={pending[field] ?? values[field]}
                  onChange={(e) => void preferences.save(field, choices[e.currentTarget.selectedIndex]!)}
                >
                  {choices.map((value) => <option value={value}>{labels[value]}</option>)}
                </select>
                <Icon name="down" size={16} />
              </label>
              {errors[field] && <p class="error" role="alert">{errors[field]}</p>}
            </div>
          ))}
        </div>
      ) : loadError.value ? (
        <div class="load-error" role="alert">{loadError.value} <button onClick={reconnect}>Retry</button></div>
      ) : (
        <p role="status">Loading…</p>
      )}
    </Sheet>
  )
}

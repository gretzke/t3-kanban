import { useLayoutEffect, useState } from 'preact/hooks'
import { APPEARANCE_CHOICES, THEME_CHOICES, THEMES } from '../src/shared/theme.ts'
import { TOKEN_SAVER_CHOICES, type AccountLimit, type TokenSaverAuto } from '../src/shared/types.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { limitText, settingNames, thresholdError } from './settings.ts'
import { loadError, preferences, reconnect } from './state.ts'

const labels = { ...THEMES, t3: 'Same as T3 Code', system: 'System', light: 'Light', dark: 'Dark', off: 'Off', on: 'On', auto: 'Auto' }
const rows = [
  { field: 'theme', choices: THEME_CHOICES },
  { field: 'appearance', choices: APPEARANCE_CHOICES },
  { field: 'tokenSaver', choices: TOKEN_SAVER_CHOICES },
] as const

export function ThemeSettings({ close }: { close: () => void }) {
  const values = preferences.settings.value
  const pending = preferences.pending.value
  const errors = preferences.errors.value
  const auto = (pending.tokenSaver ?? values?.tokenSaver) === 'auto'
  useLayoutEffect(() => () => { preferences.invalidThresholds.value = {} }, [auto])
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
          {auto && (
            <>
              <Threshold field="aheadOn" label="Turn on at" />
              <Threshold field="aheadOff" label="Turn off at" />
              <Threshold field="urgentLeft" label="Only urgent below" />
              {errors.tokenSaverAuto && <p class="error" role="alert">{errors.tokenSaverAuto}</p>}
              {values.tokenSaverState.accounts.map((account) => <Limit key={account.id} account={account} />)}
            </>
          )}
        </div>
      ) : loadError.value ? (
        <div class="load-error" role="alert">{loadError.value} <button onClick={reconnect}>Retry</button></div>
      ) : (
        <p role="status">Loading…</p>
      )}
    </Sheet>
  )
}

function Threshold({ field, label }: { field: keyof TokenSaverAuto; label: string }) {
  const current = preferences.thresholds.value!
  const [typing, setTyping] = useState<string | null>(null)
  const draft = preferences.invalidThresholds.value[field]
  const input = typing ?? (Number.isNaN(draft) ? '' : draft)
  const error = input === undefined ? null : thresholdError(current, field, input === '' ? NaN : Number(input))
  return (
    <div>
      <label>
        {label}
        <span class="threshold">
          <input
            type="number"
            inputMode="numeric"
            min={field === 'aheadOn' ? 1 : 0}
            max={100}
            value={typing ?? (error ? input : current[field])}
            aria-invalid={!!error}
            aria-describedby={error ? field + '-error' : undefined}
            onInput={(event) => setTyping(event.currentTarget.value)}
            onChange={(event) => {
              void preferences.saveThreshold(field, event.currentTarget.valueAsNumber)
              setTyping(null)
            }}
            onBlur={() => setTyping(null)}
          />
          {field === 'urgentLeft' ? '% left' : 'points ahead'}
        </span>
      </label>
      {error && <p class="error" id={field + '-error'} role="alert">{error}</p>}
    </div>
  )
}

function Limit({ account }: { account: AccountLimit }) {
  const hasValue = account.status === 'ok'
  return (
    <div class="account-limit">
      <span class="limit-name" title={account.name}>{account.name}</span>
      {hasValue && (
        <span class="limit-track" aria-hidden="true">
          <span style={{ width: account.used + '%' }} />
          <i style={{ left: account.elapsed + '%' }} />
        </span>
      )}
      <span class={hasValue ? 'limit-values' : 'limit-status'}>
        {limitText(account).map((text) => <span>{text}</span>)}
      </span>
    </div>
  )
}

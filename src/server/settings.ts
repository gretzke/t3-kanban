import { APPEARANCE_CHOICES, THEME_CHOICES } from '../shared/theme.ts'
import { LIMITS, TOKEN_SAVER_CHOICES, type Settings, type TokenSaverAuto, type TokenSaverChoice } from '../shared/types.ts'
import type { App } from './app.ts'
import { badRequest } from './errors.ts'
import type { Fields } from './input.ts'

/** The settings of the user, for all devices. Other modules keep their own values in the same table. */

const DEFAULT_DAYS = 7
const NEVER = 'never'

export function tokenSaverChoice(app: App): TokenSaverChoice {
  const saved = savedValue(app, 'tokenSaver')
  return TOKEN_SAVER_CHOICES.find((choice) => choice === saved) ?? 'off'
}

function autoParameters(value: unknown): TokenSaverAuto {
  if (!value || typeof value !== 'object') throw badRequest('"tokenSaverAuto" must contain all three thresholds')
  const { aheadOn, aheadOff, urgentLeft } = value as TokenSaverAuto
  for (const [field, number] of Object.entries({ aheadOn, aheadOff, urgentLeft })) {
    const min = field === 'aheadOn' ? 1 : 0
    if (!Number.isInteger(number) || number < min || number > 100) {
      throw badRequest(`"${field}" must be a whole number from ${min} to 100`)
    }
  }
  if (aheadOff >= aheadOn) throw badRequest('"aheadOff" must be lower than "aheadOn"')
  return { aheadOn, aheadOff, urgentLeft }
}

function savedParameters(app: App): TokenSaverAuto {
  const saved = savedValue(app, 'tokenSaverAuto')
  if (saved) {
    try {
      return autoParameters(JSON.parse(saved))
    } catch {
      // Ignore a damaged setting.
    }
  }
  return { aheadOn: 10, aheadOff: 5, urgentLeft: 15 }
}

export function getSettings(app: App): Settings {
  const days = savedValue(app, 'archiveDoneDays')
  const theme = savedValue(app, 'theme')
  const appearance = savedValue(app, 'appearance')
  return {
    archiveDoneDays: days === NEVER ? null : Number(days ?? DEFAULT_DAYS),
    tokenSaver: tokenSaverChoice(app),
    tokenSaverAuto: savedParameters(app),
    theme: THEME_CHOICES.find((choice) => choice === theme) ?? 't3',
    appearance: APPEARANCE_CHOICES.find((choice) => choice === appearance) ?? 't3',
  }
}

/** Writes only the given values. */
export function writeSettings(app: App, change: Partial<Settings>): void {
  const { archiveDoneDays: days, theme, appearance, tokenSaver, tokenSaverAuto } = change
  app.db.tx(() => {
    if (days !== undefined) saveValue(app, 'archiveDoneDays', days === null ? NEVER : String(days))
    if (theme !== undefined) saveValue(app, 'theme', theme)
    if (appearance !== undefined) saveValue(app, 'appearance', appearance)
    if (tokenSaver !== undefined) saveValue(app, 'tokenSaver', tokenSaver)
    if (tokenSaverAuto !== undefined) saveValue(app, 'tokenSaverAuto', JSON.stringify(tokenSaverAuto))
    app.db.changed('settings')
    if (theme !== undefined || appearance !== undefined) app.db.changed('theme')
  })
}

/** An older page sends only the setting that it knows. */
export function settingsFields(fields: Fields): Partial<Settings> {
  const change: Partial<Settings> = {}
  if (fields.archiveDoneDays !== undefined) change.archiveDoneDays = daysValue(fields.archiveDoneDays)
  if (fields.theme !== undefined) change.theme = choiceValue('theme', fields.theme, THEME_CHOICES)
  if (fields.appearance !== undefined) {
    change.appearance = choiceValue('appearance', fields.appearance, APPEARANCE_CHOICES)
  }
  if (fields.tokenSaver !== undefined) {
    change.tokenSaver = choiceValue('tokenSaver', fields.tokenSaver, TOKEN_SAVER_CHOICES)
  }
  if (fields.tokenSaverAuto !== undefined) change.tokenSaverAuto = autoParameters(fields.tokenSaverAuto)
  if (Object.keys(change).length === 0) {
    throw badRequest('Send one or more of "archiveDoneDays", "theme", "appearance", "tokenSaver" and "tokenSaverAuto"')
  }
  return change
}

function daysValue(days: unknown): number | null {
  if (days === null) return null
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > LIMITS.archiveDays) {
    throw badRequest(`"archiveDoneDays" must be a whole number from 1 to ${LIMITS.archiveDays}, or null for never`)
  }
  return days
}

function choiceValue<T extends string>(name: string, value: unknown, choices: readonly T[]): T {
  const choice = choices.find((known) => known === value)
  if (!choice) throw badRequest(`"${name}" must be one of ${choices.join(', ')}`)
  return choice
}

export function savedValue(app: App, key: string): string | null {
  return app.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value ?? null
}

/** Null removes the value. Returns whether it changed. The caller has a transaction. */
export function saveValue(app: App, key: string, value: string | null): boolean {
  if (savedValue(app, key) === value) return false
  app.db.run('DELETE FROM settings WHERE key = ?', key)
  if (value !== null) app.db.run('INSERT INTO settings (key, value) VALUES (?, ?)', key, value)
  return true
}

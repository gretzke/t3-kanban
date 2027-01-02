import type { AccountLimit, SettingsView, TokenSaverAuto, TokenSaverLevel, TokenSaverState } from '../shared/types.ts'
import type { App } from './app.ts'
import { isSameArea, type AreaId } from './areas.ts'
import { getSettings, savedValue, saveValue, tokenSaverChoice } from './settings.ts'
import { isFresh, type WeeklyLimit } from './t3-limits.ts'

export interface Account extends Partial<WeeklyLimit> {
  id: string
  name: string
  status: AccountLimit['status']
  isAhead: boolean
  isLow: boolean
}

export interface SavedState {
  readAt: string
  parameters: TokenSaverAuto
  accounts: Account[]
  parts: (AreaId & { accounts: string[]; level: TokenSaverLevel })[]
}

export function loadTokenSaver(app: App): SavedState | null {
  const value = savedValue(app, 'tokenSaverState')
  if (!value) return null
  try {
    const state: SavedState = JSON.parse(value)
    if (!Number.isFinite(Date.parse(state.readAt)) || !state.parameters ||
        !Array.isArray(state.accounts) || !Array.isArray(state.parts)) return null
    if (!state.accounts.every((a) => typeof a.id === 'string' && typeof a.name === 'string' &&
        ['ok', 'missing', 'none'].includes(a.status) && typeof a.isAhead === 'boolean' && typeof a.isLow === 'boolean' &&
        (a.used === undefined ? a.status !== 'ok' : hasLimit(a)))) return null
    if (!state.parts.every((p) => Array.isArray(p.accounts) && ['off', 'on', 'urgent'].includes(p.level))) return null
    return state
  } catch {
    return null
  }
}

export function saveTokenSaver(app: App, state: SavedState | null): void {
  saveValue(app, 'tokenSaverState', state && JSON.stringify(state))
}

export function highestLevel(levels: TokenSaverLevel[]): TokenSaverLevel {
  return levels.includes('urgent') ? 'urgent' : levels.includes('on') ? 'on' : 'off'
}

// A check compares every area. Read and parse the saved levels just once for each side of the change.
export function tokenSaverLevels(app: App): (area: AreaId | null) => TokenSaverLevel {
  const choice = tokenSaverChoice(app)
  if (choice !== 'auto') return () => choice
  const parts = loadTokenSaver(app)?.parts ?? []
  return (area) => area
    ? parts.find((part) => isSameArea(part, area))?.level ?? 'off'
    : highestLevel(parts.map((part) => part.level))
}

/** A null area means that the agent's part could not be determined. */
export function tokenSaverLevel(app: App, area: AreaId | null): TokenSaverLevel {
  return tokenSaverLevels(app)(area)
}

export function hasLimit(account: Account): account is Account & WeeklyLimit {
  return Number.isFinite(account.used) && Number.isFinite(account.windowMs) && account.windowMs! > 0 &&
    Number.isFinite(Date.parse(account.resetsAt!)) && Number.isFinite(Date.parse(account.checkedAt!))
}

export function elapsed(limit: WeeklyLimit, now: number): number {
  return Math.max(0, 100 - 100 * (Date.parse(limit.resetsAt) - now) / limit.windowMs)
}

function accountView(account: Account, now: number): AccountLimit {
  const { id, name, status } = account
  if (!hasLimit(account) || Date.parse(account.resetsAt) <= now) {
    return { id, name, status: status === 'none' ? 'none' : 'missing',
      used: null, elapsed: null, left: null, resetsAt: null, checkedAt: null }
  }
  const { used, resetsAt, checkedAt } = account
  return {
    id, name, status: status === 'ok' && isFresh(account, now) ? 'ok' : 'missing',
    used, elapsed: elapsed(account, now), left: 100 - used, resetsAt, checkedAt,
  }
}

export function tokenSaverState(app: App, time: Date): TokenSaverState {
  const choice = tokenSaverChoice(app)
  if (choice !== 'auto') return { isOn: choice === 'on', accounts: [] }
  const state = loadTokenSaver(app)
  return {
    isOn: state?.parts.some((part) => part.level !== 'off') ?? false,
    accounts: state?.accounts.map((account) => accountView(account, time.getTime())) ?? [],
  }
}

export function settingsView(app: App): SettingsView {
  return { ...getSettings(app), tokenSaverState: tokenSaverState(app, new Date()) }
}

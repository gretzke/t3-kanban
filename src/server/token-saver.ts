import type { Settings, TokenSaverAuto, TokenSaverLevel } from '../shared/types.ts'
import type { App } from './app.ts'
import { areasWithChat, isSameArea } from './areas.ts'
import { addTokenSaverNews } from './outbox.ts'
import { getSettings, tokenSaverChoice } from './settings.ts'
import { agentsSince } from './t3-db.ts'
import { isFresh, readLimits, type Reading } from './t3-limits.ts'
import {
  elapsed, hasLimit, highestLevel, loadTokenSaver, saveTokenSaver, tokenSaverLevels, type Account, type SavedState,
} from './token-saver-state.ts'

const HOUR = 3_600_000
const READ_INTERVAL = 5 * 60_000

function accountLevel(account: Account): TokenSaverLevel {
  return account.isLow ? 'urgent' : account.isAhead ? 'on' : 'off'
}

function accountsAt(
  previous: SavedState | null,
  readings: Reading[],
  parameters: TokenSaverAuto,
  now: number,
): Account[] {
  const before = new Map(previous?.accounts.map((account) => [account.id, account]))
  const current = new Map(readings.map((reading) => [reading.id, reading]))
  const accounts: Account[] = []
  const { aheadOn, aheadOff, urgentLeft } = parameters
  const old = previous?.parameters
  for (const id of [...new Set([...before.keys(), ...current.keys()])].sort()) {
    const last = before.get(id)
    const value = current.get(id)
    if (value?.status === 'disabled') continue
    if (value?.status === 'ok') {
      const same = last?.resetsAt && Math.abs(Date.parse(last.resetsAt) - Date.parse(value.resetsAt)) < 12 * HOUR
      const wasAhead = same && last.isAhead && old?.aheadOn === aheadOn && old.aheadOff === aheadOff
      const wasLow = same && last.isLow && old?.urgentLeft === urgentLeft
      accounts.push({
        ...value,
        isAhead: value.used - elapsed(value, now) > (wasAhead ? aheadOff : aheadOn),
        isLow: 100 - value.used < urgentLeft + (wasLow ? 2 : 0),
      })
    } else if (value?.status === 'none') {
      accounts.push({ id, name: value.name, status: 'none', isAhead: false, isLow: false })
    } else if (last && hasLimit(last) && Date.parse(last.resetsAt) >= now - 8 * 24 * HOUR) {
      const active = Date.parse(last.resetsAt) > now
      accounts.push({ ...last, status: 'missing', isAhead: active && last.isAhead, isLow: active && last.isLow })
    } else if (value?.status === 'missing') {
      accounts.push({ id, name: value.name, status: 'missing', isAhead: false, isLow: false })
    }
  }
  return accounts
}

/** A settings edit reuses only values that are still current. It does not move the next read. */
function savedReadings(state: SavedState, time: Date): Reading[] {
  return state.accounts.map((account) => {
    const { id, name, status } = account
    if (status === 'ok' && hasLimit(account) && isFresh(account, time.getTime())) {
      const { used, resetsAt, checkedAt, windowMs } = account
      return { id, name, status, used, resetsAt, checkedAt, windowMs }
    }
    return { id, name, status: status === 'none' ? 'none' : 'missing' }
  })
}

type Chats = ReturnType<typeof areasWithChat>

/** Read T3 Code before taking the write lock of the board. */
function collect(app: App, chats: Chats, previous: SavedState | null, time: Date, reuse: boolean) {
  const readings = reuse && previous ? savedReadings(previous, time) : readLimits(app.config.t3Caches, time)
  const since = agentsSince(time)
  const parts = chats.map((area) => {
    const saved = previous?.parts.find((part) => isSameArea(part, area))?.accounts
    const others = chats.filter((other) => other !== area).map((other) => other.chat)
    const accounts = (reuse ? null : app.t3db.accountsUsed(area.chat, since, others)) ?? saved ?? []
    return { projectId: area.projectId, subProjectId: area.subProjectId, accounts }
  })
  return { readings, parts, previous, time, readAt: reuse && previous ? previous.readAt : time.toISOString() }
}

function applyReadings(app: App, { readings, parts, previous, time, readAt }: ReturnType<typeof collect>): void {
  const parameters = getSettings(app).tokenSaverAuto
  const accounts = accountsAt(previous, readings, parameters, time.getTime())
  const levels = new Map(accounts.map((account) => [account.id, accountLevel(account)]))
  const state = {
    readAt, parameters, accounts,
    parts: parts.map((part) => ({
      ...part, level: highestLevel(part.accounts.map((id) => levels.get(id) ?? 'off')),
    })),
  }
  saveTokenSaver(app, state)
  if (!previous || JSON.stringify({ ...previous, readAt }) !== JSON.stringify(state)) app.db.changed('settings')
}

/** Compare across the entire switch, including the first reading when switching to Auto. */
function update(app: App, chats: Chats, write: () => void): void {
  app.db.tx(() => {
    const before = tokenSaverLevels(app)
    write()
    const after = tokenSaverLevels(app)
    const changed = chats.filter((area) => after(area) !== before(area))
    if (changed.length) addTokenSaverNews(app, changed)
  })
}

export function checkTokenSaver(app: App, time: Date, force = false): void {
  if (tokenSaverChoice(app) !== 'auto') return
  const previous = loadTokenSaver(app)
  const age = previous ? time.getTime() - Date.parse(previous.readAt) : Infinity
  if (!force && age >= 0 && age < READ_INTERVAL) return
  const chats = areasWithChat(app).filter((area) => !area.hidden)
  const input = collect(app, chats, previous, time, false)
  update(app, chats, () => applyReadings(app, input))
}

export function changeTokenSaver(app: App, change: Partial<Settings>, write: () => void): void {
  const current = tokenSaverChoice(app)
  const choice = change.tokenSaver ?? current
  if (choice === current && !(choice === 'auto' && change.tokenSaverAuto)) return app.db.tx(write)
  const previous = current === 'auto' ? loadTokenSaver(app) : null
  if (choice === current && !previous) return app.db.tx(write)
  const chats = areasWithChat(app).filter((area) => !area.hidden)
  const input = choice === 'auto' ? collect(app, chats, previous, new Date(), current === 'auto') : null
  update(app, chats, () => {
    write()
    if (input) applyReadings(app, input)
    else saveTokenSaver(app, null)
  })
}

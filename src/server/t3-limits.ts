import { closeSync, constants, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseTime } from '../shared/time.ts'
import { cutToLine } from './input.ts'

const HOUR = 3_600_000
const MAX_BYTES = 1024 * 1024

export interface WeeklyLimit {
  used: number
  resetsAt: string
  windowMs: number
  checkedAt: string
}

export type Reading = { id: string; name: string } & (
  | ({ status: 'ok' } & WeeklyLimit)
  | { status: 'none' | 'missing' | 'disabled' | 'unlisted' }
)

/** This is an internal cache. Keep only the fields of the limit, even on an error. */
export function readLimits(folder: string, time: Date): Reading[] {
  try {
    return readdirSync(folder).sort().filter((file) => file.endsWith('.json') && file.length > 5).map((file) => {
      const id = file.slice(0, -5)
      try {
        return reading(id, readCache(join(folder, file)), time.getTime())
      } catch {
        return { id, name: id, status: 'unlisted' }
      }
    })
  } catch {
    return []
  }
}

function readCache(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_BYTES) return null
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const count = readSync(fd, bytes, offset, stat.size - offset, null)
      if (!count) return null
      offset += count
    }
    return JSON.parse(bytes.toString())
  } finally {
    closeSync(fd)
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function timestamp(value: unknown): number {
  return typeof value === 'string' ? parseTime(value)?.getTime() ?? NaN : NaN
}

function current(checked: number, now: number): boolean {
  // T3 Code writes the cache only when a value changes, so a quiet account can have an older reading.
  return checked >= now - 24 * HOUR && checked <= now + 5 * 60_000
}

function inWindow(reset: number, windowMs: number, now: number): boolean {
  return reset > now && reset <= now + windowMs + HOUR
}

export function isFresh(limit: WeeklyLimit, now: number): boolean {
  return current(Date.parse(limit.checkedAt), now) && inWindow(Date.parse(limit.resetsAt), limit.windowMs, now)
}

function reading(id: string, file: unknown, now: number): Reading {
  if (!record(file) || file.instanceId !== id) return { id, name: id, status: 'unlisted' }
  const name = typeof file.displayName === 'string' ? cutToLine(file.displayName, 60) || id : id
  if (file.enabled === false) return { id, name, status: 'disabled' }
  const limits = file.usageLimits
  const unknown: Reading = { id, name, status: 'unlisted' }
  if (file.enabled !== true || !record(limits)) return unknown
  if (limits.unavailable != null) {
    return record(limits.unavailable) && limits.unavailable.reason === 'probeFailed'
      ? { id, name, status: 'missing' }
      : unknown
  }
  const checked = timestamp(limits.checkedAt)
  if (!current(checked, now) || !Array.isArray(limits.windows)) return unknown
  let best: WeeklyLimit | undefined
  let hasOther = false
  let hasWeekly = false
  for (const window of limits.windows) {
    if (!record(window) || typeof window.kind !== 'string' || !window.kind) continue
    if (window.kind !== 'weekly' || (typeof window.id === 'string' && window.id.startsWith('seven_day_')) ||
        window.modelIds != null || window.providerIds != null) {
      hasOther = true
      continue
    }
    hasWeekly = true
    const used = window.usedPercent
    const reset = timestamp(window.resetsAt)
    const mins = window.windowDurationMins === undefined ? 10080 : window.windowDurationMins
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || !Number.isFinite(reset)) continue
    if (typeof mins !== 'number' || mins <= 0 || !Number.isFinite(mins * 60_000)) continue
    const windowMs = mins * 60_000
    if (!inWindow(reset, windowMs, now)) continue
    const resetsAt = new Date(reset).toISOString()
    if (!best || resetsAt > best.resetsAt || (resetsAt === best.resetsAt && used > best.used)) {
      best = { used: Math.min(100, used), resetsAt, windowMs, checkedAt: new Date(checked).toISOString() }
    }
  }
  if (best) return { id, name, status: 'ok', ...best }
  return !hasWeekly && hasOther ? { id, name, status: 'none' } : unknown
}

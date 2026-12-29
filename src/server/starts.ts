import type { App } from './app.ts'
import { now } from './db.ts'
import { notifyNotStarted, readStartNotification } from './notifications.ts'

/**
 * The tickets that were started by their time and that nobody took yet. A row disappears when the
 * ticket leaves Todo, or when it is claimed, archived or deleted.
 */

/** The most messages for one start, whatever their result. Only the user can add one. */
export const MAX_SENDS = 5
const LATE_AFTER_MS = 24 * 3_600_000

export interface StartRow {
  ticket_id: number
  due_at: string
  /** Messages about this start, counted when the send begins. */
  sends: number
  /** Time since the start in which the Mac was awake and online. */
  online_ms: number
  /** The chat had its turn, or the user stopped it. No further message goes out. */
  decided: number
  late_at: string | null
  key: string
  project_id: string
}

const SELECT_START = `SELECT s.*, p.prefix || '-' || t.number AS key, t.project_id
  FROM starts s JOIN tickets t ON t.id = s.ticket_id JOIN projects p ON p.id = t.project_id`

export function insertStart(app: App, ticketId: number, dueAt: string): void {
  app.db.run('INSERT INTO starts (ticket_id, due_at) VALUES (?, ?)', ticketId, dueAt)
}

export function isStarted(app: App, ticketId: number): boolean {
  return app.db.get('SELECT 1 FROM starts WHERE ticket_id = ?', ticketId) !== undefined
}

export function endStart(app: App, ticketId: number): void {
  if (app.db.run('DELETE FROM starts WHERE ticket_id = ?', ticketId) > 0) readStartNotification(app, ticketId)
}

export function startsOfProject(app: App, projectId: string): StartRow[] {
  return app.db.all<StartRow>(`${SELECT_START} WHERE t.project_id = ? ORDER BY s.due_at, s.ticket_id`, projectId)
}

export function startsOfMessage(app: App, messageId: number): StartRow[] {
  return app.db.all<StartRow>(
    `${SELECT_START} WHERE s.ticket_id IN (SELECT ticket_id FROM message_items WHERE message_id = ?) ORDER BY s.ticket_id`,
    messageId,
  )
}

export function projectsWithStarts(app: App): string[] {
  return app.db
    .all<{ id: string }>('SELECT DISTINCT project_id AS id FROM tickets WHERE id IN (SELECT ticket_id FROM starts)')
    .map(({ id }) => id)
}

export function countSend(app: App, messageId: number): void {
  app.db.run(
    'UPDATE starts SET sends = sends + 1 WHERE ticket_id IN (SELECT ticket_id FROM message_items WHERE message_id = ?)',
    messageId,
  )
}

/** False for a start that is decided, because it needs none. */
export function areSendsUsed(app: App, ticketId: number): boolean {
  const start = app.db.get('SELECT 1 FROM starts WHERE ticket_id = ? AND decided = 0 AND sends >= ?', ticketId, MAX_SENDS)
  return start !== undefined
}

export function decideStart(app: App, ticketId: number): void {
  app.db.run('UPDATE starts SET decided = 1 WHERE ticket_id = ?', ticketId)
}

export function hasStartsInTime(app: App): boolean {
  return app.db.get('SELECT 1 FROM starts WHERE late_at IS NULL') !== undefined
}

export function addOnlineTime(app: App, ms: number): void {
  app.db.tx(() => {
    app.db.run('UPDATE starts SET online_ms = online_ms + ? WHERE late_at IS NULL', ms)
    const late = app.db.all<{ id: number }>(
      'SELECT ticket_id AS id FROM starts WHERE late_at IS NULL AND online_ms >= ?',
      LATE_AFTER_MS,
    )
    for (const { id } of late) makeLate(app, id)
  })
}

/** Nobody took the ticket in time. The user gets one notification for each start. */
export function makeLate(app: App, ticketId: number): void {
  if (app.db.run('UPDATE starts SET late_at = ? WHERE ticket_id = ? AND late_at IS NULL', now(), ticketId) === 0) return
  const ticket = app.db.get<{ key: string; title: string; project_id: string; due_at: string; parent_key: string | null }>(
    `SELECT p.prefix || '-' || t.number AS key, t.title, t.project_id, s.due_at,
       p.prefix || '-' || parent.number AS parent_key
     FROM starts s JOIN tickets t ON t.id = s.ticket_id JOIN projects p ON p.id = t.project_id
       LEFT JOIN tickets parent ON parent.id = t.parent_id
     WHERE s.ticket_id = ?`,
    ticketId,
  )!
  notifyNotStarted(app, { ...ticket, id: ticketId })
  app.db.changed('tickets', ticket.key)
  if (ticket.parent_key) app.db.changed('tickets', ticket.parent_key)
  app.log('warn', 'ticket.late', { key: ticket.key })
}

export function makeProjectLate(app: App, projectId: string): void {
  app.db.tx(() => {
    for (const start of startsOfProject(app, projectId)) makeLate(app, start.ticket_id)
  })
}

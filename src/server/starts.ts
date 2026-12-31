import type { App } from './app.ts'
import { now } from './db.ts'
import { notifyNotStarted, endStartNotification } from './notifications.ts'
import type { Step } from './start-step.ts'

/**
 * The tickets that were started by their time and that nobody took yet. A row disappears when the
 * ticket leaves Todo, or when it is claimed, archived or deleted.
 */

const LATE_AFTER_MS = 24 * 3_600_000

/** The item tells that the ticket is in Todo. The other kind without a comment tells that the user made it urgent. */
export const IS_ANNOUNCEMENT = 'comment_id IS NULL AND is_change = 0'

export interface StartRow {
  ticket_id: number
  due_at: string
  /** The newest message about the ticket before this start. The clock can jump back, so times do not tell it. */
  last_message_id: number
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
  app.db.run(
    `INSERT INTO starts (ticket_id, due_at, last_message_id)
     VALUES (:ticket, :due,
       (SELECT COALESCE(MAX(message_id), 0) FROM message_items WHERE ticket_id = :ticket AND ${IS_ANNOUNCEMENT}))`,
    { ticket: ticketId, due: dueAt },
  )
}

/** The ticket has another receiver now, so its messages begin again. */
export function resetStart(app: App, ticketId: number): void {
  app.db.run(
    `UPDATE starts SET sends = 0, decided = 0, last_message_id =
       (SELECT COALESCE(MAX(message_id), 0) FROM message_items WHERE ticket_id = :ticket AND ${IS_ANNOUNCEMENT})
     WHERE ticket_id = :ticket`,
    { ticket: ticketId },
  )
}

/**
 * The ticket is back at a receiver that had it before, so all sends since its start count again. A message has the number
 * of its own sends only since the last retry of the user.
 */
export function followMessages(app: App, ticketId: number, since: string): void {
  const { sends, first } = app.db.get<{ sends: number; first: number | null }>(
    `SELECT SUM(MAX(attempts, 1)) AS sends, MIN(id) AS first FROM messages
     WHERE id IN (SELECT message_id FROM message_items WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT})
       AND first_attempt_at IS NOT NULL AND attempt_at >= ?`,
    ticketId,
    since,
  )!
  if (first === null) return
  app.db.run('UPDATE starts SET sends = ?, last_message_id = ? WHERE ticket_id = ?', sends, first - 1, ticketId)
}

/** The orchestrator that decided about the area of the ticket has it, so nobody needs a message. */
export function decideStart(app: App, ticketId: number): void {
  app.db.run('UPDATE starts SET decided = 1 WHERE ticket_id = ?', ticketId)
}

/** Undefined for an ordinary ticket. */
export function sendsOfStart(app: App, ticketId: number): number | undefined {
  return app.db.get<{ sends: number }>('SELECT sends FROM starts WHERE ticket_id = ?', ticketId)?.sends
}

export function endStart(app: App, ticketId: number): void {
  if (app.db.run('DELETE FROM starts WHERE ticket_id = ?', ticketId) > 0) endStartNotification(app, ticketId)
}

export function startsOfProject(app: App, projectId: string): StartRow[] {
  return app.db.all<StartRow>(`${SELECT_START} WHERE t.project_id = ? ORDER BY s.due_at, s.ticket_id`, projectId)
}

/** Only the starts that the message is about. An older message says nothing about a start that began again. */
export function startsOfMessage(app: App, messageId: number): StartRow[] {
  return app.db.all<StartRow>(
    `${SELECT_START} WHERE s.last_message_id < :message
       AND s.ticket_id IN (SELECT ticket_id FROM message_items WHERE message_id = :message) ORDER BY s.ticket_id`,
    { message: messageId },
  )
}

export function projectsWithStarts(app: App): string[] {
  return app.db
    .all<{ id: string }>('SELECT DISTINCT project_id AS id FROM tickets WHERE id IN (SELECT ticket_id FROM starts)')
    .map(({ id }) => id)
}

/** Minus 1 takes a send back. */
export function countSend(app: App, messageId: number, change: 1 | -1 = 1): void {
  app.db.run(
    `UPDATE starts SET sends = MAX(sends + ?, 0)
     WHERE last_message_id < ? AND ticket_id IN (SELECT ticket_id FROM message_items WHERE message_id = ?)`,
    change,
    messageId,
    messageId,
  )
}

/** Saves the end of the messages for a start, and that it is late. */
export function applyStep(app: App, ticketId: number, step: Step): void {
  if (step === 'decided' || step === 'decided-and-late') {
    app.db.run('UPDATE starts SET decided = 1 WHERE ticket_id = ?', ticketId)
  }
  if (step === 'late' || step === 'decided-and-late') makeLate(app, ticketId)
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

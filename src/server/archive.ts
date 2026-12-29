import { LIMITS, type Settings, type TicketDetail, type TicketSummary } from '../shared/types.ts'
import { HUMAN, requireHuman, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { badRequest, conflict } from './errors.ts'
import type { Fields } from './input.ts'
import { addTicketItem, dropTicketItem, wasAnnounced } from './outbox.ts'
import { SEARCH_TEXTS, wordsOf } from './search.ts'
import { normalizeTag } from './tags.ts'
import {
  defaultPosition,
  HAS_TAGS,
  reportMove,
  SELECT_TICKET,
  ticketByKey,
  ticketById,
  ticketDetail,
  ticketSummary,
  type TicketRow,
} from './tickets.ts'

/** An archived ticket keeps its status, so that a restore puts it back into its column. */

const DAY_MS = 24 * 3_600_000
const DEFAULT_DAYS = 7
const NEVER = 'never'

export function archiveTicket(app: App, actor: Actor, key: string): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (ticket.archived_at === null) setArchived(app, ticket, now())
    return ticketDetail(app, actor, ticket.id)
  })
}

/** Archives the tickets that are in Done for the configured time. */
export function archiveDue(app: App, time: Date): void {
  const { archiveDoneDays: days } = getSettings(app)
  if (days === null) return
  app.db.tx(() => {
    const due = app.db.all<TicketRow>(
      `${SELECT_TICKET} WHERE t.status = 'done' AND t.archived_at IS NULL AND t.done_at <= ?`,
      new Date(time.getTime() - days * DAY_MS).toISOString(),
    )
    for (const ticket of due) setArchived(app, ticket, time.toISOString())
    if (due.length > 0) app.log('info', 'tickets.archived', { count: due.length })
  })
}

function setArchived(app: App, ticket: TicketRow, time: string): void {
  app.db.run('UPDATE tickets SET archived_at = ? WHERE id = ?', time, ticket.id)
  dropTicketItem(app, ticket.id)
  reportMove(app, ticket)
}

export function restoreTicket(app: App, actor: Actor, key: string): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (ticket.archived_at !== null) {
      app.db.run(
        `UPDATE tickets SET archived_at = NULL, position = ?, done_at = CASE WHEN status = 'done' THEN ? END
         WHERE id = ?`,
        defaultPosition(app, ticket.status),
        now(),
        ticket.id,
      )
      const isFree = ticket.status === 'todo' && ticket.thread_id === null
      // The archive removed the ticket from a message that was not sent yet.
      if (actor.type === 'human' && isFree && !wasAnnounced(app, ticket)) addTicketItem(app, ticket)
      reportMove(app, ticket)
    }
    return ticketDetail(app, actor, ticket.id)
  })
}

export interface ArchiveFilter {
  projectId: string | null
  tags: string[]
  text: string
  /** Key of the last ticket of the page before. */
  before: string | null
}

export function listArchive(app: App, filter: ArchiveFilter): TicketSummary[] {
  const last = filter.before === null ? null : ticketByKey(app, filter.before)
  if (last?.archived_at === null) throw conflict(`${last.key} is no longer in the archive. Load the archive again.`)
  const rows = app.db.all<{ id: number }>(
    `SELECT t.id FROM tickets t
     WHERE t.archived_at IS NOT NULL AND (:project IS NULL OR t.project_id = :project) AND ${HAS_TAGS}
       AND (:time IS NULL OR (t.archived_at, t.id) < (:time, :id))
       AND (json_array_length(:words) = 0 OR has_words(:words,
         (SELECT group_concat(heading || char(10) || body, char(10)) FROM (${SEARCH_TEXTS}) WHERE ticket_id = t.id)))
     ORDER BY t.archived_at DESC, t.id DESC LIMIT :limit`,
    {
      project: filter.projectId,
      tags: JSON.stringify([...new Set(filter.tags.map(normalizeTag))]),
      time: last?.archived_at ?? null,
      id: last?.id ?? null,
      words: JSON.stringify(wordsOf(filter.text)),
      limit: LIMITS.archivePage,
    },
  )
  return rows.map(({ id }) => ticketSummary(app, HUMAN, ticketById(app, id)!))
}

/* The setting. Only the user sees and changes it. */

export function getSettings(app: App): Settings {
  const saved = app.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'archiveDoneDays'")
  if (saved?.value === NEVER) return { archiveDoneDays: null }
  return { archiveDoneDays: saved ? Number(saved.value) : DEFAULT_DAYS }
}

export function setSettings(app: App, actor: Actor, { archiveDoneDays: days }: Settings): Settings {
  requireHuman(actor)
  return app.db.tx(() => {
    app.db.run(
      `INSERT INTO settings (key, value) VALUES ('archiveDoneDays', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      days === null ? NEVER : String(days),
    )
    app.db.changed('settings')
    archiveDue(app, new Date())
    return getSettings(app)
  })
}

export function settingsFields(fields: Fields): Settings {
  const days = fields.archiveDoneDays
  if (days === null) return { archiveDoneDays: null }
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > LIMITS.archiveDays) {
    throw badRequest(`"archiveDoneDays" must be a whole number from 1 to ${LIMITS.archiveDays}, or null for never`)
  }
  return { archiveDoneDays: days }
}

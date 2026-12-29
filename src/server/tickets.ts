import type {
  Author,
  BoardState,
  Comment,
  Media,
  Status,
  ThreadState,
  TicketDetail,
  TicketSummary,
} from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { createDelivery, deliveryOf } from './deliveries.ts'
import { AppError, badRequest, conflict, notFound } from './errors.ts'
import { statusLabel } from './input.ts'
import { assignMedia, mediaOf, removeFilesAfterCommit, toMedia, type MediaRow } from './media.ts'
import { boardCounts, notifyTicket } from './notifications.ts'
import { cancelQueuedPickup, latestPickup, queuePickup, toPickup } from './pickups.ts'
import { listProjects, projectById, threadLink } from './projects.ts'
import { questionsOfTicket } from './questions.ts'
import { deleteUnusedTags, insertTags, normalizeTag, tagsOfTicket } from './tags.ts'

const DONE_PER_PROJECT = 30
const MIN_GAP = 1e-6

export interface TicketRow {
  id: number
  key: string
  project_id: string
  title: string
  description: string
  status: Status
  position: number
  created_by: Author
  thread_id: string | null
  thread_state: ThreadState | null
  thread_run_id: string | null
  thread_error: string | null
  created_at: string
  updated_at: string
  status_changed_at: string
}

const SELECT_TICKET = `SELECT t.*, p.prefix || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = t.project_id`

export function isActive(status: Status): boolean {
  return status === 'todo' || status === 'in_progress'
}

export function ticketById(app: App, id: number): TicketRow | undefined {
  return app.db.get<TicketRow>(`${SELECT_TICKET} WHERE t.id = ?`, id)
}

export function ticketByKey(app: App, key: string): TicketRow {
  const match = /^([a-z0-9]+)-(\d{1,15})$/i.exec(key)
  const ticket =
    match &&
    app.db.get<TicketRow>(
      `${SELECT_TICKET} WHERE p.prefix = ? AND t.number = ?`,
      match[1]!.toUpperCase(),
      Number(match[2]),
    )
  if (!ticket) throw notFound(`Ticket ${key} does not exist`)
  return ticket
}

export function ticketsOfThread(app: App, threadId: string): TicketRow[] {
  return app.db.all<TicketRow>(
    `${SELECT_TICKET} WHERE t.thread_id = ? AND t.status IN ('todo', 'in_progress')`,
    threadId,
  )
}

export function ticketSummary(app: App, actor: Actor, row: TicketRow): TicketSummary {
  const media = mediaOf(app, 'ticket_id', row.id)
  const cover = media.find((item) => /^(image|video)\//.test(item.mime))
  const counts = app.db.get<{ comments: number; questions: number }>(
    `SELECT (SELECT COUNT(*) FROM comments WHERE ticket_id = :id) AS comments,
       (SELECT COUNT(*) FROM questions WHERE ticket_id = :id AND status = 'open') AS questions`,
    { id: row.id },
  )!
  const pickup = latestPickup(app, row.id)
  return {
    key: row.key,
    projectId: row.project_id,
    title: row.title,
    status: row.status,
    position: row.position,
    tags: tagsOfTicket(app, row.id),
    createdBy: row.created_by,
    commentCount: counts.comments,
    mediaCount: media.length,
    cover: cover ? toMedia(app, cover, actor) : null,
    openQuestions: counts.questions,
    pickup: pickup ? toPickup(app, pickup) : null,
    thread: row.thread_id
      ? {
          id: row.thread_id,
          link: threadLink(app, row.thread_id),
          state: row.thread_state,
          error: row.thread_error,
        }
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusChangedAt: row.status_changed_at,
  }
}

export function ticketDetail(app: App, actor: Actor, id: number): TicketDetail {
  const row = ticketById(app, id)!
  return {
    ...ticketSummary(app, actor, row),
    description: row.description,
    media: mediaOf(app, 'ticket_id', id).map((item) => toMedia(app, item, actor)),
    comments: app.db
      .all<CommentRow>('SELECT * FROM comments WHERE ticket_id = ? ORDER BY id', id)
      .map((comment) => toComment(app, actor, comment)),
    questions: questionsOfTicket(app, actor, id),
  }
}

export function getTicket(app: App, actor: Actor, key: string): TicketDetail {
  return ticketDetail(app, actor, ticketByKey(app, key).id)
}

export function boardState(app: App, actor: Actor): BoardState {
  const projects = listProjects(app)
  const visible = new Set(projects.map((project) => project.id))
  const rows = app.db.all<TicketRow>(
    `SELECT * FROM (
       SELECT t.*, p.prefix || '-' || t.number AS key,
         ROW_NUMBER() OVER (PARTITION BY t.project_id, t.status ORDER BY t.status_changed_at DESC, t.id DESC) AS age
       FROM tickets t JOIN projects p ON p.id = t.project_id)
     WHERE status <> 'done' OR age <= ?
     ORDER BY status, position`,
    DONE_PER_PROJECT,
  )
  return {
    projects,
    tickets: rows.filter((row) => visible.has(row.project_id)).map((row) => ticketSummary(app, actor, row)),
    counts: boardCounts(app),
    maxUploadBytes: app.config.maxUploadMB * 1024 * 1024,
  }
}

export function listTickets(
  app: App,
  actor: Actor,
  filter: { projectId: string | null; statuses: Status[]; tags: string[]; limit: number },
): TicketSummary[] {
  const rows = app.db.all<TicketRow>(
    `${SELECT_TICKET}
     WHERE (:project IS NULL OR t.project_id = :project)
       AND t.status IN (SELECT value FROM json_each(:statuses))
       AND (SELECT COUNT(*) FROM ticket_tags JOIN tags ON tags.id = tag_id
         WHERE ticket_id = t.id AND name IN (SELECT value FROM json_each(:tags))) = json_array_length(:tags)
     ORDER BY CASE t.status WHEN 'backlog' THEN 0 WHEN 'todo' THEN 1 WHEN 'in_progress' THEN 2
       WHEN 'review' THEN 3 ELSE 4 END, t.position
     LIMIT :limit`,
    {
      project: filter.projectId,
      statuses: JSON.stringify(filter.statuses),
      tags: JSON.stringify([...new Set(filter.tags.map(normalizeTag))]),
      limit: filter.limit,
    },
  )
  return rows.map((row) => ticketSummary(app, actor, row))
}

export interface NewTicket {
  clientId: string | null
  projectId: string
  title: string
  description: string
  status: Status
  tags: string[]
  mediaIds: string[]
  claim: boolean
}

export function createTicket(app: App, actor: Actor, input: NewTicket): TicketDetail {
  return app.db.tx(() => {
    const earlier = input.clientId && idOfClient(app, 'tickets', input.clientId)
    if (earlier) return ticketDetail(app, actor, earlier)
    const project = projectById(app, input.projectId)
    if (project.hidden) throw badRequest('The project is archived or deleted in T3 Code')
    const { next_number: number } = app.db.get<{ next_number: number }>(
      'UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS next_number',
      project.id,
    )!
    const time = now()
    const id = app.db.insert(
      `INSERT INTO tickets (project_id, number, title, description, status, position, created_by, created_by_thread,
         client_id, created_at, updated_at, status_changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      project.id,
      number,
      input.title,
      input.description,
      input.status,
      defaultPosition(app, input.status),
      actor.type,
      actor.type === 'agent' ? actor.threadId : null,
      input.clientId,
      time,
      time,
      time,
    )
    insertTags(app, { id, project_id: project.id }, input.tags.map(normalizeTag))
    assignMedia(app, input.mediaIds, 'ticket_id', id)
    if (actor.type === 'human') {
      app.db.run('UPDATE projects SET last_used_at = ? WHERE id = ?', time, project.id)
      if (input.status === 'todo') queuePickup(app, id)
    }
    const ticket = ticketById(app, id)!
    if (input.claim) claimInTransaction(app, actor, ticket, false)
    reportMove(app, ticket)
    return ticketDetail(app, actor, id)
  })
}

function idOfClient(app: App, table: 'tickets' | 'comments', clientId: string): number | undefined {
  return app.db.get<{ id: number }>(`SELECT id FROM ${table} WHERE client_id = ?`, clientId)?.id
}

export function editTicket(
  app: App,
  actor: Actor,
  key: string,
  changes: { title?: string; description?: string },
): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    app.db.run(
      'UPDATE tickets SET title = ?, description = ? WHERE id = ?',
      changes.title ?? ticket.title,
      changes.description ?? ticket.description,
      ticket.id,
    )
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

export function attachMedia(app: App, actor: Actor, key: string, mediaIds: string[]): TicketDetail {
  if (mediaIds.length === 0) throw badRequest('"mediaIds" must not be empty')
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    assignMedia(app, mediaIds, 'ticket_id', ticket.id)
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

export function touchTicket(app: App, ticket: Pick<TicketRow, 'id' | 'key'>): void {
  app.db.run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), ticket.id)
  app.db.changed('tickets', ticket.key)
}

function reportMove(app: App, ticket: TicketRow): void {
  app.db.changed('tickets', ticket.key)
  // The ticket counts of the project changed.
  app.db.changed('projects')
}

/** Todo and Backlog are queues, so a ticket joins at the end. In the other columns the newest is on top. */
function defaultPosition(app: App, status: Status): number {
  const atEnd = status === 'todo' || status === 'backlog'
  const edge = app.db.get<{ position: number | null }>(
    `SELECT ${atEnd ? 'MAX' : 'MIN'}(position) AS position FROM tickets WHERE status = ?`,
    status,
  )?.position
  if (edge === null || edge === undefined) return 0
  return atEnd ? edge + 1 : edge - 1
}

/** The place directly before another ticket, or the end of the column for null. */
function positionBefore(app: App, status: Status, before: string | null, movedId: number): number {
  const neighbor = before === null ? null : ticketByKey(app, before)
  if (neighbor && neighbor.status !== status) {
    throw conflict(`${neighbor.key} is no longer in ${statusLabel(status)}. Load the board again.`)
  }
  if (neighbor?.id === movedId) return neighbor.position
  const previous = app.db.get<{ position: number | null }>(
    'SELECT MAX(position) AS position FROM tickets WHERE status = ? AND id <> ? AND position < ?',
    status,
    movedId,
    neighbor?.position ?? Number.MAX_VALUE,
  )!.position
  if (!neighbor) return previous === null ? 0 : previous + 1
  if (previous === null) return neighbor.position - 1
  if (neighbor.position - previous >= MIN_GAP) return (previous + neighbor.position) / 2
  renumber(app, status)
  return positionBefore(app, status, before, movedId)
}

function renumber(app: App, status: Status): void {
  app.db.run(
    `UPDATE tickets SET position = ranked.rank
     FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, id) AS rank FROM tickets WHERE status = ?) AS ranked
     WHERE tickets.id = ranked.id`,
    status,
  )
  app.db.changed('tickets')
}

export interface Move {
  status: Status
  before?: string | null | undefined
  /** Only an agent sends a comment with a move. */
  comment?: { body: string; mediaIds: string[] }
}

export function moveTicket(app: App, actor: Actor, key: string, move: Move): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (actor.type === 'agent' && move.status === 'in_progress') throw badRequest(`Use kanban claim ${ticket.key}.`)
    const isNewStatus = ticket.status !== move.status
    if (move.before !== undefined) {
      setStatus(app, ticket, move.status, positionBefore(app, move.status, move.before, ticket.id))
    } else if (isNewStatus) {
      setStatus(app, ticket, move.status, defaultPosition(app, move.status))
    }
    if (move.comment) insertComment(app, actor, ticket, { clientId: null, ...move.comment })
    if (actor.type === 'human') {
      if (isNewStatus && move.status === 'todo') queuePickup(app, ticket.id)
    } else {
      finishAgentMove(app, actor.threadId, ticket, move.status, isNewStatus)
    }
    return ticketDetail(app, actor, ticket.id)
  })
}

function finishAgentMove(
  app: App,
  threadId: string | null,
  ticket: TicketRow,
  status: Status,
  isNewStatus: boolean,
): void {
  const givesBack = status === 'todo' || status === 'backlog'
  if (givesBack && threadId !== null && ticket.thread_id === threadId) detachThread(app, ticket.id)
  if (isNewStatus && status === 'review') {
    const moved = ticketById(app, ticket.id)!
    notifyTicket(app, moved, 'review', moved.status_changed_at, 'Ready for review')
  }
}

export function detachThread(app: App, ticketId: number): void {
  app.db.run(
    `UPDATE tickets SET thread_id = NULL, thread_state = NULL, thread_run_id = NULL, thread_error = NULL,
       claimed_at = NULL
     WHERE id = ?`,
    ticketId,
  )
}

function setStatus(app: App, ticket: TicketRow, status: Status, position: number): void {
  const time = now()
  if (status === ticket.status) {
    app.db.run('UPDATE tickets SET position = ?, updated_at = ? WHERE id = ?', position, time, ticket.id)
  } else {
    cancelQueuedPickup(app, ticket.id)
    app.db.run(
      'UPDATE tickets SET status = ?, position = ?, status_changed_at = ?, updated_at = ? WHERE id = ?',
      status,
      position,
      time,
      time,
      ticket.id,
    )
    if (!isActive(status)) {
      app.db.run('UPDATE tickets SET thread_state = NULL, thread_error = NULL WHERE id = ?', ticket.id)
    }
  }
  reportMove(app, ticket)
}

export function claimTicket(app: App, actor: Actor, key: string, takeover: boolean): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    claimInTransaction(app, actor, ticket, takeover)
    return ticketDetail(app, actor, ticket.id)
  })
}

function claimInTransaction(app: App, actor: Actor, ticket: TicketRow, takeover: boolean): void {
  const threadId = requireThread(actor)
  const isOwn = ticket.thread_id === threadId
  if (!isOwn) checkClaim(app, ticket, takeover)
  cancelQueuedPickup(app, ticket.id)
  if (isOwn && ticket.status === 'in_progress' && ticket.thread_state === 'running') return

  if (ticket.status !== 'in_progress') {
    setStatus(app, ticket, 'in_progress', defaultPosition(app, 'in_progress'))
  }
  app.db.run(
    `UPDATE tickets SET thread_id = ?, thread_state = 'running', thread_error = NULL, claimed_at = ?,
       thread_run_id = CASE WHEN ? THEN thread_run_id ELSE NULL END
     WHERE id = ?`,
    threadId,
    now(),
    isOwn ? 1 : 0,
    ticket.id,
  )
  touchTicket(app, ticket)
}

function checkClaim(app: App, ticket: TicketRow, takeover: boolean): void {
  if (latestPickup(app, ticket.id)?.state === 'starting') throw startingConflict(ticket.key)
  if (ticket.thread_id === null) {
    if (ticket.status !== 'review' && ticket.status !== 'done') return
    throw conflict(`${ticket.key} is in ${statusLabel(ticket.status)}. Move it to todo first.`)
  }
  const hasEnded = ticket.thread_state === 'ended' || ticket.thread_state === 'failed'
  if (takeover && (hasEnded || ticket.status !== 'in_progress')) return
  throw conflict(
    `${ticket.key} is claimed by another thread: ${threadLink(app, ticket.thread_id) ?? ticket.thread_id}. ` +
      'Choose another ticket, or use --takeover if that thread has ended.',
  )
}

export function startingConflict(key: string): AppError {
  return conflict(`A thread is starting for ${key}. Try again in one minute.`)
}

/** Starts or resumes the work now, or tries it again after a failure. */
export function startTicket(app: App, actor: Actor, key: string, newThread: boolean): TicketDetail {
  requireHuman(actor)
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (!isActive(ticket.status)) throw conflict(`${ticket.key} is not in Todo or In progress`)
    const state = latestPickup(app, ticket.id)?.state
    if (state === 'queued') throw conflict(`${ticket.key} already waits for a free slot`)
    if (state === 'starting') throw conflict(`A thread is starting for ${ticket.key}`)
    if (ticket.thread_state === 'running' || ticket.thread_state === 'needs_input') {
      throw conflict(`The thread of ${ticket.key} is still running`)
    }
    if (newThread) {
      detachThread(app, ticket.id)
      cancelCommentDeliveries(app, ticket.id)
    }
    queuePickup(app, ticket.id)
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

function cancelCommentDeliveries(app: App, ticketId: number): void {
  app.db.run(
    `UPDATE deliveries SET state = 'cancelled', error = NULL, updated_at = ?
     WHERE state IN ('pending', 'failed', 'uncertain')
       AND comment_id IN (SELECT id FROM comments WHERE ticket_id = ?)`,
    now(),
    ticketId,
  )
}

export function deleteTicket(app: App, actor: Actor, key: string, force: boolean): void {
  app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (!force) checkDelete(app, ticket)
    const files = app.db.all<Pick<MediaRow, 'id'>>(
      'SELECT id FROM media WHERE ticket_id = :id OR comment_id IN (SELECT id FROM comments WHERE ticket_id = :id)',
      { id: ticket.id },
    )
    app.db.run('DELETE FROM tickets WHERE id = ?', ticket.id)
    deleteUnusedTags(app)
    removeFilesAfterCommit(
      app,
      files.map(({ id }) => id),
    )
    reportMove(app, ticket)
    app.db.changed('questions')
    app.db.changed('notifications')
    app.log('info', 'ticket.deleted', { key: ticket.key, by: actor.type })
  })
}

function checkDelete(app: App, ticket: TicketRow): void {
  if (latestPickup(app, ticket.id)?.state === 'starting') {
    throw conflict(`A thread is starting for ${ticket.key}`, 'Use force to delete the ticket anyway.')
  }
  const waiting = app.db.get(
    `SELECT 1 FROM deliveries JOIN comments ON comments.id = comment_id
     WHERE ticket_id = ? AND state IN ('pending', 'sending', 'uncertain')`,
    ticket.id,
  )
  if (waiting) {
    throw conflict(`A comment on ${ticket.key} is not delivered yet`, 'Use force to delete the ticket anyway.')
  }
}

interface CommentRow {
  id: number
  author: Author
  thread_id: string | null
  body: string
  created_at: string
}

export interface NewComment {
  clientId: string | null
  body: string
  mediaIds: string[]
}

function toComment(app: App, actor: Actor, row: CommentRow): Comment {
  const media: Media[] = mediaOf(app, 'comment_id', row.id).map((item) => toMedia(app, item, actor))
  return {
    id: row.id,
    author: row.author,
    body: row.body,
    threadId: row.thread_id,
    media,
    delivery: deliveryOf(app, 'comment_id', row.id),
    createdAt: row.created_at,
  }
}

export function addComment(app: App, actor: Actor, key: string, input: NewComment): Comment {
  return app.db.tx(() => {
    const id =
      (input.clientId && idOfClient(app, 'comments', input.clientId)) ||
      insertComment(app, actor, ticketByKey(app, key), input)
    return toComment(app, actor, app.db.get<CommentRow>('SELECT * FROM comments WHERE id = ?', id)!)
  })
}

/** A comment of the user also goes to the thread of the ticket. A comment of an agent never does. */
function insertComment(app: App, actor: Actor, ticket: TicketRow, input: NewComment): number {
  if (input.body.trim() === '' && input.mediaIds.length === 0) throw badRequest('The comment is empty')
  const id = app.db.insert(
    'INSERT INTO comments (ticket_id, author, thread_id, body, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ticket.id,
    actor.type,
    actor.type === 'agent' ? actor.threadId : null,
    input.body,
    input.clientId,
    now(),
  )
  assignMedia(app, input.mediaIds, 'comment_id', id)
  if (actor.type === 'human') {
    const isStarting = latestPickup(app, ticket.id)?.state === 'starting'
    if (ticket.thread_id || isStarting) createDelivery(app, 'comment', id, ticket.thread_id)
  }
  touchTicket(app, ticket)
  return id
}

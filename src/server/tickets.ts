import type {
  Author,
  BoardState,
  Comment,
  Media,
  Status,
  TicketDetail,
  TicketSummary,
} from '../shared/types.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { commitsOfTicket } from './commits.ts'
import { now } from './db.ts'
import { docsOfTicket } from './docs.ts'
import { badRequest, conflict, notFound } from './errors.ts'
import { statusLabel } from './input.ts'
import { assignMedia, mediaOf, removeFilesAfterCommit, toMedia, type MediaRow } from './media.ts'
import { boardCounts, notifyReview } from './notifications.ts'
import {
  addCommentItem,
  addTicketItem,
  deliveryOfComment,
  deliveryOfTicket,
  dropTicketItem,
  hasUndeliveredNews,
  removeTicketItems,
} from './outbox.ts'
import { listProjects, projectById, threadRef } from './projects.ts'
import { questionsOfTicket } from './questions.ts'
import { deleteUnusedTags, insertTags, normalizeTag, tagsOfTicket } from './tags.ts'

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
  claimed_at: string | null
  created_at: string
  updated_at: string
  status_changed_at: string
  archived_at: string | null
}

export const SELECT_TICKET = `SELECT t.*, p.prefix || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = t.project_id`

/** All tags of the JSON list :tags. */
export const HAS_TAGS = `(SELECT COUNT(*) FROM ticket_tags JOIN tags ON tags.id = tag_id
  WHERE ticket_id = t.id AND name IN (SELECT value FROM json_each(:tags))) = json_array_length(:tags)`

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

export function ticketSummary(app: App, actor: Actor, row: TicketRow): TicketSummary {
  const media = mediaOf(app, 'ticket_id', row.id)
  const cover = media.find((item) => /^(image|video)\//.test(item.mime))
  const counts = app.db.get<{ comments: number; questions: number; docs: number }>(
    `SELECT (SELECT COUNT(*) FROM comments WHERE ticket_id = :id) AS comments,
       (SELECT COUNT(*) FROM questions WHERE ticket_id = :id AND status = 'open') AS questions,
       (SELECT COUNT(*) FROM docs WHERE ticket_id = :id) AS docs`,
    { id: row.id },
  )!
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
    docCount: counts.docs,
    thread: row.thread_id === null ? null : threadRef(app, row.thread_id),
    delivery: deliveryOfTicket(app, row.id, row.status === 'todo'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusChangedAt: row.status_changed_at,
    archivedAt: row.archived_at,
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
    docs: docsOfTicket(app, id),
    commits: commitsOfTicket(app, id),
  }
}

export function getTicket(app: App, actor: Actor, key: string): TicketDetail {
  return ticketDetail(app, actor, ticketByKey(app, key).id)
}

export function boardState(app: App, actor: Actor): BoardState {
  const rows = app.db.all<TicketRow>(`${SELECT_TICKET} WHERE t.archived_at IS NULL ORDER BY t.status, t.position`)
  return {
    projects: listProjects(app),
    tickets: rows.map((row) => ticketSummary(app, actor, row)),
    counts: boardCounts(app),
    maxUploadBytes: app.config.maxUploadMB * 1024 * 1024,
  }
}

export function listTickets(
  app: App,
  actor: Actor,
  filter: { projectId: string | null; statuses: Status[]; tags: string[]; archived: boolean; limit: number },
): TicketSummary[] {
  const rows = app.db.all<TicketRow>(
    `${SELECT_TICKET}
     WHERE (:project IS NULL OR t.project_id = :project)
       AND t.status IN (SELECT value FROM json_each(:statuses))
       AND (t.archived_at IS NOT NULL) = :archived AND ${HAS_TAGS}
     ORDER BY CASE t.status WHEN 'backlog' THEN 0 WHEN 'todo' THEN 1 WHEN 'in_progress' THEN 2
       WHEN 'review' THEN 3 ELSE 4 END, t.position
     LIMIT :limit`,
    {
      project: filter.projectId,
      statuses: JSON.stringify(filter.statuses),
      tags: JSON.stringify([...new Set(filter.tags.map(normalizeTag))]),
      archived: filter.archived ? 1 : 0,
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
         client_id, created_at, updated_at, status_changed_at, done_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      input.status === 'done' ? time : null,
    )
    insertTags(app, { id, project_id: project.id }, input.tags.map(normalizeTag))
    assignMedia(app, input.mediaIds, 'ticket_id', id)
    if (actor.type === 'human') {
      app.db.run('UPDATE projects SET last_used_at = ? WHERE id = ?', time, project.id)
      if (input.status === 'todo') addTicketItem(app, { id, project_id: project.id })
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

export function reportMove(app: App, ticket: TicketRow): void {
  app.db.changed('tickets', ticket.key)
  // The ticket counts of the project changed.
  app.db.changed('projects')
}

/** Todo and Backlog are queues, so a ticket joins at the end. In the other columns the newest is on top. */
export function defaultPosition(app: App, status: Status): number {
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
  if (neighbor && (neighbor.status !== status || neighbor.archived_at !== null)) {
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
    checkNotArchived(ticket)
    if (actor.type === 'agent' && move.status === 'in_progress') throw badRequest(`Use kanban claim ${ticket.key}.`)
    const isNewStatus = ticket.status !== move.status
    if (move.before !== undefined) {
      setStatus(app, ticket, move.status, positionBefore(app, move.status, move.before, ticket.id))
    } else if (isNewStatus) {
      setStatus(app, ticket, move.status, defaultPosition(app, move.status))
    }
    if (move.comment) insertComment(app, actor, ticket, { clientId: null, ...move.comment })
    if (isNewStatus && actor.type === 'human' && move.status === 'todo') addTicketItem(app, ticket)
    if (isNewStatus && actor.type === 'agent' && move.status === 'review') notifyReview(app, ticketById(app, ticket.id)!)
    return ticketDetail(app, actor, ticket.id)
  })
}

function checkNotArchived(ticket: TicketRow): void {
  if (ticket.archived_at !== null) throw conflict(`${ticket.key} is archived. Restore it first.`)
}

function setStatus(app: App, ticket: TicketRow, status: Status, position: number): void {
  const time = now()
  if (status === ticket.status) {
    app.db.run('UPDATE tickets SET position = ?, updated_at = ? WHERE id = ?', position, time, ticket.id)
  } else {
    app.db.run(
      `UPDATE tickets SET status = :status, position = :position, status_changed_at = :time, updated_at = :time,
         done_at = CASE WHEN :status = 'done' THEN :time END
       WHERE id = :id`,
      { status, position, time, id: ticket.id },
    )
    if (status === 'todo' || status === 'backlog') {
      // The ticket is free again. The orchestrator chat decides who works on it.
      app.db.run('UPDATE tickets SET thread_id = NULL, claimed_at = NULL WHERE id = ?', ticket.id)
    }
    if (ticket.status === 'todo') dropTicketItem(app, ticket.id)
  }
  reportMove(app, ticket)
}

export function claimTicket(app: App, actor: Actor, key: string, takeover: boolean): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    checkNotArchived(ticket)
    claimInTransaction(app, actor, ticket, takeover)
    return ticketDetail(app, actor, ticket.id)
  })
}

function claimInTransaction(app: App, actor: Actor, ticket: TicketRow, takeover: boolean): void {
  const threadId = requireThread(actor)
  checkClaim(app, ticket, threadId, takeover)
  if (ticket.status !== 'in_progress') {
    setStatus(app, ticket, 'in_progress', defaultPosition(app, 'in_progress'))
  }
  app.db.run('UPDATE tickets SET thread_id = ?, claimed_at = ? WHERE id = ?', threadId, now(), ticket.id)
  touchTicket(app, ticket)
}

function checkClaim(app: App, ticket: TicketRow, threadId: string, takeover: boolean): void {
  if (ticket.thread_id === threadId) {
    if (ticket.status !== 'in_progress') return
    // Subagents of one chat share its thread id, so the second claim must fail.
    throw conflict(
      `${ticket.key} is already claimed by this thread since ${ticket.claimed_at}. ` +
        'If you made that claim, continue. If another subagent made it, choose another ticket.',
    )
  }
  if (ticket.status === 'review' || ticket.status === 'done') {
    throw conflict(`${ticket.key} is in ${statusLabel(ticket.status)}. Move it to todo first.`)
  }
  if (ticket.thread_id !== null && !takeover) {
    throw conflict(
      `${ticket.key} is claimed by another thread: ${threadRef(app, ticket.thread_id).link ?? ticket.thread_id}. ` +
        'Choose another ticket, or use --takeover if you replace that thread.',
    )
  }
}

export function deleteTicket(app: App, actor: Actor, key: string, force: boolean): void {
  app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    if (!force && hasUndeliveredNews(app, ticket.id)) {
      throw conflict(
        `A message about ${ticket.key} is not delivered yet`,
        'Use force to delete the ticket anyway.',
      )
    }
    const files = app.db.all<Pick<MediaRow, 'id'>>(
      'SELECT id FROM media WHERE ticket_id = :id OR comment_id IN (SELECT id FROM comments WHERE ticket_id = :id)',
      { id: ticket.id },
    )
    removeTicketItems(app, ticket.id)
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
    delivery: deliveryOfComment(app, row.id),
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

/** A comment of the user also goes to the orchestrator chat. A comment of an agent never does. */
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
  if (actor.type === 'human') addCommentItem(app, ticket, id)
  touchTicket(app, ticket)
  return id
}

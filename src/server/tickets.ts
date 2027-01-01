import { rankOf } from '../shared/order.ts'
import {
  PRIORITIES,
  STATUSES,
  type Author,
  type BoardState,
  type Comment,
  type EditTicketBody,
  type Media,
  type Priority,
  type Progress,
  type Status,
  type SubProjectRef,
  type TicketDetail,
  type TicketRef,
  type TicketSummary,
} from '../shared/types.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { areaOfOrchestrator, areaOfTicket, hasSubProjects, isSameArea, requestedArea } from './areas.ts'
import { commitsOfTicket } from './commits.ts'
import { now } from './db.ts'
import { docsOfTicket } from './docs.ts'
import { takeDraft } from './drafts.ts'
import { badRequest, conflict, notFound } from './errors.ts'
import { statusLabel, type DeleteOptions } from './input.ts'
import { assignMedia, mediaOf, removeFilesAfterCommit, toMedia, type MediaRow } from './media.ts'
import { boardCounts, endReviewNotification, notifyReview } from './notifications.ts'
import {
  addCommentItem,
  addTicketItem,
  deliveryOfComment,
  deliveryOfTicket,
  dropTicketItem,
  hasUndeliveredNews,
  isArrivalUnknown,
  isReceiver,
  receiverOfTicket,
  refreshChats,
  removeTicketItems,
  tellNewArea,
  tellUrgent,
  type OpenWakes,
} from './outbox.ts'
import { listProjects, projectById, threadRef } from './projects.ts'
import { questionsOfTicket } from './questions.ts'
import { standingKey, standingSummaries } from './standing.ts'
import { endStart, insertStart } from './starts.ts'
import { deleteUnusedTags, insertTags, normalizeTag, tagsOfTicket } from './tags.ts'
import { boardTheme } from './theme.ts'

const MIN_GAP = 1e-6
const MAX_NAMED = 5

export interface TicketRow {
  id: number
  key: string
  project_id: string
  title: string
  description: string
  status: Status
  priority: Priority
  position: number
  created_by: Author
  thread_id: string | null
  claimed_at: string | null
  created_at: string
  updated_at: string
  status_changed_at: string
  archived_at: string | null
  start_at: string | null
  late_since: string | null
  /** The sub-project. A sub-ticket has the one of its parent. Null for the main part. */
  area_id: number | null
  area_name: string | null
  parent_id: number | null
  parent_key: string | null
  parent_title: string | null
  standing_id: number | null
  standing_version: number | null
  standing_name: string | null
}

/** The name of the standing task in the version whose worker made the ticket t. */
export const STANDING_NAME = `(SELECT json_extract(content_json, '$.name') FROM standing_versions
    WHERE standing_id = t.standing_id AND version = t.standing_version) AS standing_name`

/** A parent is always in the same project. */
export const SELECT_TICKET = `SELECT t.*, p.prefix || '-' || t.number AS key,
    p.prefix || '-' || parent.number AS parent_key, parent.title AS parent_title, area.id AS area_id, area.name AS area_name,
    (SELECT due_at FROM starts WHERE ticket_id = t.id AND late_at IS NOT NULL) AS late_since,
    ${STANDING_NAME}
  FROM tickets t JOIN projects p ON p.id = t.project_id LEFT JOIN tickets parent ON parent.id = t.parent_id
    LEFT JOIN sub_projects area ON area.id = COALESCE(t.sub_project_id, parent.sub_project_id)`

/** All tags of the JSON list :tags. */
export const HAS_TAGS = `(SELECT COUNT(*) FROM ticket_tags JOIN tags ON tags.id = tag_id
  WHERE ticket_id = t.id AND name IN (SELECT value FROM json_each(:tags))) = json_array_length(:tags)`

/** One of the JSON list :priorities. */
const HAS_PRIORITY = 't.priority IN (SELECT value FROM json_each(:priorities))'

/** The index of t.priority in PRIORITIES. In Done and in the archive all tickets count as medium. */
export const RANK = `CASE WHEN t.status = 'done' OR t.archived_at IS NOT NULL THEN ${PRIORITIES.indexOf('medium')}
  ${PRIORITIES.map((priority, index) => `WHEN t.priority = '${priority}' THEN ${index}`).join(' ')} END`

export function ticketById(app: App, id: number): TicketRow | undefined {
  return app.db.get<TicketRow>(`${SELECT_TICKET} WHERE t.id = ?`, id)
}

export function ticketByKey(app: App, key: string): TicketRow {
  const ticket = findTicket(app, key)
  if (!ticket) throw notFound(`Ticket ${key} does not exist`)
  return ticket
}

function findTicket(app: App, key: string): TicketRow | undefined {
  const match = /^([a-z0-9]+)-(\d{1,15})$/i.exec(key)
  if (!match) return undefined
  return app.db.get<TicketRow>(
    `${SELECT_TICKET} WHERE p.prefix = ? AND t.number = ?`,
    match[1]!.toUpperCase(),
    Number(match[2]),
  )
}

export function subticketsOf(app: App, id: number): TicketRow[] {
  return app.db.all<TicketRow>(`${SELECT_TICKET} WHERE t.parent_id = ? ORDER BY ${RANK}, t.id`, id)
}

export function parentOf(row: Pick<TicketRow, 'parent_key' | 'parent_title'>): TicketRef | null {
  return row.parent_key === null ? null : { key: row.parent_key, title: row.parent_title! }
}

export function subProjectOf(row: Pick<TicketRow, 'area_id' | 'area_name'>): SubProjectRef | null {
  return row.area_id === null ? null : { id: row.area_id, name: row.area_name! }
}

export function standingOf(
  row: Pick<TicketRow, 'standing_id' | 'standing_version' | 'standing_name'>,
): TicketSummary['standing'] {
  if (row.standing_id === null) return null
  return { key: standingKey(row.standing_id), name: row.standing_name!, version: row.standing_version! }
}

function progressOf(app: App, id: number): Progress | null {
  const progress = app.db.get<Progress>(
    "SELECT COUNT(*) FILTER (WHERE status = 'done') AS done, COUNT(*) AS total FROM tickets WHERE parent_id = ?",
    id,
  )!
  return progress.total === 0 ? null : { done: progress.done, total: progress.total }
}

/** A list gives the same wakes to all its tickets. */
export function ticketSummary(app: App, actor: Actor, row: TicketRow, wakes?: OpenWakes): TicketSummary {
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
    subProject: subProjectOf(row),
    parent: parentOf(row),
    progress: progressOf(app, row.id),
    title: row.title,
    status: row.status,
    priority: row.priority,
    position: row.position,
    tags: tagsOfTicket(app, row.id),
    createdBy: row.created_by,
    commentCount: counts.comments,
    mediaCount: media.length,
    cover: cover ? toMedia(app, cover, actor) : null,
    openQuestions: counts.questions,
    docCount: counts.docs,
    thread: row.thread_id === null ? null : threadRef(app, row.thread_id),
    delivery: deliveryOfTicket(app, row, wakes),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusChangedAt: row.status_changed_at,
    archivedAt: row.archived_at,
    startAt: row.start_at,
    lateSince: row.late_since,
    standing: standingOf(row),
  }
}

export function ticketSummaries(app: App, actor: Actor, rows: TicketRow[]): TicketSummary[] {
  const wakes: OpenWakes = new Map()
  return rows.map((row) => ticketSummary(app, actor, row, wakes))
}

export function ticketDetail(app: App, actor: Actor, id: number): TicketDetail {
  const row = ticketById(app, id)!
  const wakes: OpenWakes = new Map()
  return {
    ...ticketSummary(app, actor, row, wakes),
    description: row.description,
    subtickets: subticketsOf(app, id).map((subticket) => ticketSummary(app, actor, subticket, wakes)),
    media: mediaOf(app, 'ticket_id', id).map((item) => toMedia(app, item, actor)),
    comments: app.db
      .all<CommentRow>('SELECT * FROM comments WHERE ticket_id = ? ORDER BY id', id)
      .map((comment) => toComment(app, actor, comment, wakes)),
    questions: questionsOfTicket(app, actor, id, wakes),
    docs: docsOfTicket(app, id),
    commits: commitsOfTicket(app, id),
  }
}

export function getTicket(app: App, actor: Actor, key: string): TicketDetail {
  return ticketDetail(app, actor, ticketByKey(app, key).id)
}

export function boardState(app: App, actor: Actor): BoardState {
  const rows = app.db.all<TicketRow>(
    `${SELECT_TICKET} WHERE t.archived_at IS NULL ORDER BY t.status, ${RANK}, t.position, t.id`,
  )
  return {
    projects: listProjects(app),
    tickets: ticketSummaries(app, actor, rows),
    standing: standingSummaries(app),
    counts: boardCounts(app),
    maxUploadBytes: app.config.maxUploadMB * 1024 * 1024,
    theme: boardTheme(app),
  }
}

export interface TicketFilter {
  projectId: string | null
  /** Null is the main part of the project. Missing means the whole project. */
  subProjectId?: number | null | undefined
  /** Only the sub-tickets of this ticket, whatever their project and archive state. Else only top-level tickets. */
  parentKey: string | null
  /** Null means all, but for tickets on the board only those with open work. */
  statuses: Status[] | null
  /** Null means all. */
  priorities: Priority[] | null
  tags: string[]
  archived: boolean
  limit: number
}

/** SQL for a SELECT_TICKET: the ticket is in the area of the filter. */
const IN_AREA = '(:whole OR area.id IS :area)'

const areaValues = ({ subProjectId }: Pick<TicketFilter, 'subProjectId'>) => ({
  whole: subProjectId === undefined ? 1 : 0,
  area: subProjectId ?? null,
})

export function listTickets(app: App, actor: Actor, filter: TicketFilter): TicketSummary[] {
  const parent = filter.parentKey === null ? null : ticketByKey(app, filter.parentKey)
  const onlyOpen = filter.statuses === null && parent === null && !filter.archived
  const rows = app.db.all<TicketRow>(
    `${SELECT_TICKET}
     WHERE CASE WHEN :parent IS NULL
         THEN t.parent_id IS NULL AND (:project IS NULL OR t.project_id = :project)
           AND (t.archived_at IS NOT NULL) = :archived
         ELSE t.parent_id = :parent END
       AND CASE WHEN :open
         THEN t.status <> 'done' OR EXISTS (SELECT 1 FROM tickets s WHERE s.parent_id = t.id AND s.status <> 'done')
         ELSE t.status IN (SELECT value FROM json_each(:statuses)) END
       AND ${IN_AREA} AND ${HAS_TAGS} AND ${HAS_PRIORITY}
     ORDER BY CASE WHEN :parent IS NOT NULL THEN NULL WHEN t.status = 'backlog' THEN 0 WHEN t.status = 'todo' THEN 1
       WHEN t.status = 'in_progress' THEN 2 WHEN t.status = 'review' THEN 3 ELSE 4 END,
       ${RANK}, CASE WHEN :parent IS NULL THEN t.position END, t.id
     LIMIT :limit`,
    {
      parent: parent?.id ?? null,
      project: filter.projectId,
      ...areaValues(filter),
      open: onlyOpen ? 1 : 0,
      statuses: JSON.stringify(filter.statuses ?? STATUSES),
      priorities: JSON.stringify(filter.priorities ?? PRIORITIES),
      tags: JSON.stringify([...new Set(filter.tags.map(normalizeTag))]),
      archived: filter.archived ? 1 : 0,
      limit: filter.limit,
    },
  )
  return ticketSummaries(app, actor, rows)
}

/** The tickets with a start time, also sub-tickets, the next one first. */
export function listScheduled(
  app: App,
  actor: Actor,
  filter: Pick<TicketFilter, 'projectId' | 'subProjectId' | 'priorities' | 'tags' | 'limit'>,
): TicketSummary[] {
  const rows = app.db.all<TicketRow>(
    `${SELECT_TICKET}
     WHERE t.start_at IS NOT NULL AND (:project IS NULL OR t.project_id = :project)
       AND ${IN_AREA} AND ${HAS_TAGS} AND ${HAS_PRIORITY}
     ORDER BY t.start_at, t.id LIMIT :limit`,
    {
      project: filter.projectId,
      ...areaValues(filter),
      priorities: JSON.stringify(filter.priorities ?? PRIORITIES),
      tags: JSON.stringify([...new Set(filter.tags.map(normalizeTag))]),
      limit: filter.limit,
    },
  )
  return ticketSummaries(app, actor, rows)
}

export interface NewTicket {
  clientId: string | null
  projectId: string
  /**
   * Null is the main part. Missing means the one of the parent, else the sub-project whose chat or dispatcher the agent
   * is, else the main part.
   */
  subProjectId?: number | null | undefined
  parentKey?: string | null
  title: string
  description: string
  status: Status
  /** An instant as toISOString() writes it. */
  startAt?: string | null
  /** Default: medium. */
  priority?: Priority
  tags: string[]
  mediaIds: string[]
  claim: boolean
  /** The draft that becomes the ticket. Only the user has drafts. */
  draft?: { id: string; version: number } | undefined
  /** The standing task whose worker makes the ticket, with its approved version. */
  standing?: { id: number; version: number }
}

/** Before a transaction that reads the receiver of a ticket. The user can have settled or reopened a chat a moment ago. */
export function readChats(app: App): void {
  if (hasSubProjects(app)) refreshChats(app)
}

export function createTicket(app: App, actor: Actor, input: NewTicket): TicketDetail {
  readChats(app)
  return app.db.tx(() => {
    const earlier = input.clientId && idOfClient(app, 'tickets', input.clientId)
    if (earlier) return ticketDetail(app, actor, earlier)
    if (input.draft) takeDraft(app, actor, input.draft.id, input.draft.version)
    const { startAt = null } = input
    if (startAt !== null) {
      if (input.claim) throw badRequest('A ticket with a start time cannot be claimed now')
      if (input.status !== 'backlog') throw badRequest('A ticket with a start time must be in Backlog until then')
      checkStartTime(startAt)
    }
    const project = projectById(app, input.projectId)
    if (project.hidden) throw badRequest('The project is archived or deleted in T3 Code')
    const parent = input.parentKey == null ? null : checkParent(app, project.id, input.parentKey, null)
    const subProjectId = parent ? null : areaOfNewTicket(app, actor, project.id, input.subProjectId)
    if (parent && input.subProjectId !== undefined && input.subProjectId !== parent.area_id) {
      throw badRequest(`A sub-ticket of ${parent.key} always has the same sub-project as ${parent.key}.`)
    }
    const { next_number: number } = app.db.get<{ next_number: number }>(
      'UPDATE projects SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS next_number',
      project.id,
    )!
    const time = now()
    const id = app.db.insert(
      `INSERT INTO tickets (project_id, number, title, description, status, position, created_by, created_by_thread,
         client_id, created_at, updated_at, status_changed_at, done_at, parent_id, start_at, priority,
         standing_id, standing_version, draft_id, sub_project_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      parent?.id ?? null,
      startAt,
      input.priority ?? 'medium',
      input.standing?.id ?? null,
      input.standing?.version ?? null,
      input.draft?.id ?? null,
      subProjectId,
    )
    insertTags(app, { id, project_id: project.id }, input.tags.map(normalizeTag))
    assignMedia(app, actor, input.mediaIds, 'ticket_id', id)
    if (actor.type === 'human') app.db.run('UPDATE projects SET last_used_at = ? WHERE id = ?', time, project.id)
    const ticket = ticketById(app, id)!
    const isFree = input.status === 'todo' && !input.claim
    if (isFree && isForReceiver(app, actor, ticket, typeof input.subProjectId === 'number')) addTicketItem(app, ticket)
    if (input.claim) claimInTransaction(app, actor, ticket, false)
    reportMove(app, ticket)
    return ticketDetail(app, actor, id)
  })
}

function areaOfNewTicket(
  app: App,
  actor: Actor,
  projectId: string,
  wanted: number | null | undefined,
): number | null {
  if (wanted !== undefined) return requestedArea(app, projectId, wanted).subProjectId
  if (actor.type !== 'agent' || actor.threadId === null) return null
  const own = areaOfOrchestrator(app, actor.threadId)
  return own?.projectId === projectId ? own.subProjectId : null
}

/**
 * The receiver hears of a ticket that the user puts into Todo. It does not hear of one of an agent, because in general
 * the agent is the receiver or works for it. The exceptions are only possible in a project with sub-projects: the agent
 * named the sub-project, or it is the chat or the dispatcher of another part of the project.
 */
export function isForReceiver(app: App, actor: Actor, ticket: TicketRow, hasNamedArea = false): boolean {
  if (actor.type === 'human') return true
  if (isReceiver(app, actor, ticket.id)) return false
  if (hasNamedArea) return true
  return actor.threadId !== null && areaOfOrchestrator(app, actor.threadId)?.projectId === ticket.project_id
}

function checkStartTime(time: string): void {
  if (Date.parse(time) <= Date.now()) throw badRequest('The start time is in the past')
}

function idOfClient(app: App, table: 'tickets' | 'comments', clientId: string): number | undefined {
  return app.db.get<{ id: number }>(`SELECT id FROM ${table} WHERE client_id = ?`, clientId)?.id
}

/** The only place that checks the rules for a new parent. The ticket is null if it does not exist yet. */
function checkParent(app: App, projectId: string, parentKey: string, ticket: TicketRow | null): TicketRow {
  const parent = ticketByKey(app, parentKey)
  if (parent.id === ticket?.id) throw badRequest(`${ticket.key} cannot be its own parent`)
  if (parent.project_id !== projectId) {
    throw badRequest(
      ticket ? `${ticket.key} and ${parent.key} are in different projects` : `${parent.key} is in another project`,
    )
  }
  if (parent.parent_key !== null) {
    throw badRequest(`${parent.key} is a sub-ticket of ${parent.parent_key}, so it cannot have sub-tickets`)
  }
  if (ticket && subticketsOf(app, ticket.id).length > 0) {
    throw badRequest(`${ticket.key} has sub-tickets, so it cannot become a sub-ticket`)
  }
  checkNotArchived(parent)
  if (ticket) checkNotArchived(ticket)
  return parent
}

export function editTicket(app: App, actor: Actor, key: string, changes: EditTicketBody): TicketDetail {
  if (changes.parentKey !== undefined || changes.subProjectId !== undefined) readChats(app)
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    const { title = ticket.title, description = ticket.description, parentKey } = changes
    const hasNewParent = parentKey !== undefined && setParent(app, actor, ticket, parentKey)
    const hasNewArea = changes.subProjectId !== undefined && setArea(app, actor, ticket.id, changes.subProjectId)
    const hasNewStart = changes.startAt !== undefined && setStartTime(app, ticket, changes.startAt)
    const { priority = ticket.priority } = changes
    const hasNewPriority = setPriority(app, ticket, priority)
    const hasNewText = title !== ticket.title || description !== ticket.description
    if (!hasNewParent && !hasNewArea && !hasNewStart && !hasNewPriority && !hasNewText) {
      return ticketDetail(app, actor, ticket.id)
    }
    app.db.run('UPDATE tickets SET title = ?, description = ? WHERE id = ?', title, description, ticket.id)
    touchTicket(app, ticket)
    if (hasNewPriority && priority === 'urgent') tellUrgent(app, actor, ticket)
    if (hasNewPriority && ticket.priority === 'urgent') dropTicketItem(app, ticket.id)
    if (title !== ticket.title) {
      // The sub-tickets show the title of their parent.
      for (const subticket of subticketsOf(app, ticket.id)) reportTicket(app, subticket)
    }
    return ticketDetail(app, actor, ticket.id)
  })
}

/** Returns false if the ticket already has this parent. Without a parent it keeps the sub-project of the old one. */
function setParent(app: App, actor: Actor, ticket: TicketRow, parentKey: string | null): boolean {
  const wanted = parentKey === null ? null : findTicket(app, parentKey)?.id
  if (wanted === ticket.parent_id) return false
  checkNotArchived(ticket)
  const parent = parentKey === null ? null : checkParent(app, ticket.project_id, parentKey, ticket)
  // The old parent loses the ticket.
  reportTicket(app, ticket)
  changeArea(app, actor, ticket, () =>
    app.db.run(
      'UPDATE tickets SET parent_id = ?, sub_project_id = ? WHERE id = ?',
      parent?.id ?? null,
      parent ? null : ticket.area_id,
      ticket.id,
    ),
  )
  reportMove(app, ticket)
  return true
}

/** Returns false if the ticket already has this sub-project. Null is the main part. */
function setArea(app: App, actor: Actor, id: number, subProjectId: number | null): boolean {
  // Not the row before a change of the parent.
  const ticket = ticketById(app, id)!
  if (subProjectId === ticket.area_id) return false
  checkNotArchived(ticket)
  if (ticket.parent_key !== null) {
    throw badRequest(`${ticket.key} is a sub-ticket of ${ticket.parent_key}, so it always has the same sub-project.`)
  }
  const area = requestedArea(app, ticket.project_id, subProjectId)
  changeArea(app, actor, ticket, () =>
    app.db.run('UPDATE tickets SET sub_project_id = ? WHERE id = ?', area.subProjectId, id),
  )
  return true
}

/**
 * The only way for a ticket and its sub-tickets to get another area. The write is the change. The new receiver hears of
 * them, and the old one does not any more. In the transaction of the caller.
 */
export function changeArea(app: App, actor: Actor, ticket: Pick<TicketRow, 'id'>, write: () => void): void {
  const before = [ticket.id, ...subticketsOf(app, ticket.id).map(({ id }) => id)].map((id) => ({
    id,
    area: areaOfTicket(app, id),
    receiver: receiverOfTicket(app, id),
  }))
  write()
  const moved = before.filter(({ id, area }) => !isSameArea(area, areaOfTicket(app, id)))
  for (const { id, receiver } of moved) {
    tellNewArea(app, actor, id, receiver)
    reportMove(app, ticketById(app, id)!)
  }
  if (moved.length === 0) return
  // A question and a notification show the sub-project of their ticket.
  app.db.changed('questions')
  app.db.changed('notifications')
}

/** Returns false if the ticket already has this start time. */
function setStartTime(app: App, ticket: TicketRow, startAt: string | null): boolean {
  if (startAt === ticket.start_at) return false
  checkNotArchived(ticket)
  if (ticket.status !== 'backlog') {
    throw conflict(`${ticket.key} is in ${statusLabel(ticket.status)}. Only a ticket in Backlog can have a start time.`)
  }
  if (startAt !== null) {
    if (isArrivalUnknown(app, ticket.id)) {
      throw conflict(
        `It is not known yet whether the last message about ${ticket.key} arrived`,
        'Decide on the board, then set the time again.',
      )
    }
    checkStartTime(startAt)
  }
  app.db.run('UPDATE tickets SET start_at = ? WHERE id = ?', startAt, ticket.id)
  return true
}

/** Returns false if the ticket already has this priority. The position stays, so a change back restores the place. */
function setPriority(app: App, ticket: TicketRow, priority: Priority): boolean {
  if (priority === ticket.priority) return false
  checkNotArchived(ticket)
  app.db.run('UPDATE tickets SET priority = ? WHERE id = ?', priority, ticket.id)
  return true
}

export function attachMedia(app: App, actor: Actor, key: string, mediaIds: string[]): TicketDetail {
  if (mediaIds.length === 0) throw badRequest('"mediaIds" must not be empty')
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    assignMedia(app, actor, mediaIds, 'ticket_id', ticket.id)
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

export function touchTicket(app: App, ticket: Pick<TicketRow, 'id' | 'key'>): void {
  app.db.run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), ticket.id)
  reportTicket(app, ticket)
}

/** Also reports the parent, because its progress and its list show data of the sub-ticket. */
export function reportTicket(app: App, ticket: Pick<TicketRow, 'id' | 'key'>): void {
  app.db.changed('tickets', ticket.key)
  const parentKey = ticketById(app, ticket.id)?.parent_key
  if (parentKey) app.db.changed('tickets', parentKey)
}

export function reportMove(app: App, ticket: TicketRow): void {
  reportTicket(app, ticket)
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

/**
 * A move stays in the group of the tickets with the same priority. Before a ticket of a higher group means the
 * top of the own group, and before one of a lower group its end. The result is the key for positionBefore.
 */
function neighborInGroup(app: App, ticket: TicketRow, status: Status, before: string | null): string | null {
  if (before === null) return null
  const neighbor = ticketByKey(app, before)
  if (neighbor.status !== status || neighbor.archived_at !== null) {
    throw conflict(`${neighbor.key} is no longer in ${statusLabel(status)}. Load the board again.`)
  }
  const rank = rankOf({ priority: ticket.priority, status })
  const distance = rankOf(neighbor) - rank
  if (distance === 0) return neighbor.key
  if (distance > 0) return null
  const first = app.db.get<{ key: string }>(
    `${SELECT_TICKET} WHERE t.status = ? AND t.archived_at IS NULL AND t.id <> ? AND ${RANK} = ?
     ORDER BY t.position, t.id LIMIT 1`,
    status,
    ticket.id,
    rank,
  )
  return first?.key ?? null
}

/** The place directly before another ticket of the column, or the end of the column for null. */
function positionBefore(app: App, status: Status, before: string | null, movedId: number): number {
  const neighbor = before === null ? null : ticketByKey(app, before)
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
  if (move.status === 'todo') readChats(app)
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    checkNotArchived(ticket)
    if (actor.type === 'agent' && move.status === 'in_progress') throw badRequest(`Use kanban claim ${ticket.key}.`)
    const isNewStatus = ticket.status !== move.status
    if (move.before !== undefined) {
      const before = neighborInGroup(app, ticket, move.status, move.before)
      setStatus(app, ticket, move.status, positionBefore(app, move.status, before, ticket.id))
    } else if (isNewStatus) {
      setStatus(app, ticket, move.status, defaultPosition(app, move.status))
    }
    if (move.comment) insertComment(app, actor, ticket, { clientId: null, ...move.comment })
    if (isNewStatus && move.status === 'todo' && isForReceiver(app, actor, ticket)) addTicketItem(app, ticket)
    if (isNewStatus && actor.type === 'agent' && move.status === 'review' && ticket.parent_id === null) {
      notifyReview(app, ticketById(app, ticket.id)!)
    }
    return ticketDetail(app, actor, ticket.id)
  })
}

/** The start time came. The ticket moves as if the user moved it, and the server follows it until somebody takes it. */
export function startTicket(app: App, ticket: TicketRow): void {
  setStatus(app, ticket, 'todo', defaultPosition(app, 'todo'))
  insertStart(app, ticket.id, ticket.start_at!)
  addTicketItem(app, ticket)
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
         start_at = NULL, done_at = CASE WHEN :status = 'done' THEN :time END
       WHERE id = :id`,
      { status, position, time, id: ticket.id },
    )
    endStart(app, ticket.id)
    if (ticket.status === 'review') endReviewNotification(app, ticket.id)
    if (status === 'todo' || status === 'backlog') {
      // The ticket is free again. The orchestrator chat decides who works on it.
      app.db.run('UPDATE tickets SET thread_id = NULL, claimed_at = NULL WHERE id = ?', ticket.id)
    }
    if (ticket.status === 'todo' || ticket.status === 'in_progress') dropTicketItem(app, ticket.id)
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

export function deleteTicket(app: App, actor: Actor, key: string, options: DeleteOptions): void {
  app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    const subtickets = subticketsOf(app, ticket.id)
    if (options.subtickets !== 'all') checkSubtickets(ticket, subtickets, options.subtickets)
    const undelivered = [ticket, ...subtickets].find(({ id }) => hasUndeliveredNews(app, id))
    if (undelivered && !options.force) {
      throw conflict(
        `A message about ${undelivered.key} is not delivered yet`,
        'Use force to delete the ticket anyway.',
      )
    }
    for (const row of [...subtickets, ticket]) deleteInTransaction(app, actor, row)
  })
}

function checkSubtickets(ticket: TicketRow, subtickets: TicketRow[], confirmed: string[]): void {
  const keys = new Set(confirmed)
  if (keys.size === subtickets.length && subtickets.every(({ key }) => keys.has(key))) return
  if (keys.size === 0) {
    throw conflict(`${ticket.key} has sub-tickets: ${nameTickets(subtickets)}`, 'Use --subtickets to delete them too.')
  }
  const current = subtickets.length === 0 ? ' none.' : `: ${nameTickets(subtickets)}`
  throw conflict(
    `The sub-tickets of ${ticket.key} changed. It now has${current}`,
    'Read the ticket again before you delete it.',
  )
}

function nameTickets(tickets: TicketRow[]): string {
  const names = tickets.slice(0, MAX_NAMED).map(({ key }) => key).join(', ')
  return tickets.length > MAX_NAMED ? `${names} and ${tickets.length - MAX_NAMED} more` : names
}

function deleteInTransaction(app: App, actor: Actor, ticket: TicketRow): void {
  const files = app.db.all<Pick<MediaRow, 'id'>>(
    'SELECT id FROM media WHERE ticket_id = :id OR comment_id IN (SELECT id FROM comments WHERE ticket_id = :id)',
    { id: ticket.id },
  )
  removeTicketItems(app, ticket.id)
  // The report needs the row to find the parent.
  reportMove(app, ticket)
  app.db.run('DELETE FROM tickets WHERE id = ?', ticket.id)
  deleteUnusedTags(app)
  removeFilesAfterCommit(
    app,
    files.map(({ id }) => id),
  )
  app.db.changed('questions')
  app.db.changed('notifications')
  app.log('info', 'ticket.deleted', { key: ticket.key, by: actor.type })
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

function toComment(app: App, actor: Actor, row: CommentRow, wakes?: OpenWakes): Comment {
  const media: Media[] = mediaOf(app, 'comment_id', row.id).map((item) => toMedia(app, item, actor))
  return {
    id: row.id,
    author: row.author,
    body: row.body,
    threadId: row.thread_id,
    media,
    delivery: deliveryOfComment(app, row.id, wakes),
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
  assignMedia(app, actor, input.mediaIds, 'comment_id', id)
  if (actor.type === 'human') addCommentItem(app, ticket.id, id)
  touchTicket(app, ticket)
  return id
}

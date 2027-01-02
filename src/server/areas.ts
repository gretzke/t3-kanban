import type { SubProjectRef } from '../shared/types.ts'
import type { App } from './app.ts'
import { badRequest, notFound } from './errors.ts'

/*
 * An area is a part of a project with an own orchestrator: the main part, or one sub-project. Each area has at most one
 * registered chat and one dispatcher. Only this file and the list in projects.ts read these two columns.
 */

/** Names an area. Null as the sub-project is the main part. */
export interface AreaId {
  projectId: string
  subProjectId: number | null
}

export const mainPart = (projectId: string): AreaId => ({ projectId, subProjectId: null })

export interface Area extends AreaId {
  /** Null for the main part. */
  name: string | null
  /** The project is archived or deleted in T3 Code. */
  hidden: number
  /** The registered orchestrator chat, whatever its state. */
  chat: string | null
  dispatcher: string | null
}

interface AreaRow {
  project_id: string
  sub_project_id: number | null
  name: string | null
  hidden: number
  deleted: number
  chat: string | null
  dispatcher: string | null
}

/** SQL: a table of all areas, also the deleted ones, which have no chat and no dispatcher. */
export const AREAS = `(
  SELECT id AS project_id, NULL AS sub_project_id, NULL AS name, hidden, 0 AS deleted,
    orchestrator_thread_id AS chat, dispatcher_thread_id AS dispatcher
  FROM projects
  UNION ALL
  SELECT s.project_id, s.id, s.name, p.hidden, s.deleted_at IS NOT NULL, s.orchestrator_thread_id, s.dispatcher_thread_id
  FROM sub_projects s JOIN projects p ON p.id = s.project_id)`

/** SQL: the thread is the dispatcher of an area now. */
export const isDispatcherNow = (thread: string) =>
  `EXISTS (SELECT 1 FROM projects WHERE dispatcher_thread_id = ${thread}
    UNION ALL SELECT 1 FROM sub_projects WHERE dispatcher_thread_id = ${thread})`

const toArea = (row: AreaRow): Area => ({
  projectId: row.project_id,
  subProjectId: row.sub_project_id,
  name: row.name,
  hidden: row.hidden,
  chat: row.chat,
  dispatcher: row.dispatcher,
})

function findArea(app: App, projectId: string, subProjectId: number | null): AreaRow | undefined {
  return app.db.get<AreaRow>(`SELECT * FROM ${AREAS} WHERE project_id = ? AND sub_project_id IS ?`, projectId, subProjectId)
}

/** Also a deleted sub-project, because old messages belong to it. */
export function areaOf(app: App, projectId: string, subProjectId: number | null): Area {
  const row = findArea(app, projectId, subProjectId)
  if (!row) throw notFound(subProjectId === null ? 'This T3 project does not exist' : 'This sub-project does not exist')
  return toArea(row)
}

/** For a request of the web app. Null is the main part. */
export function requestedArea(app: App, projectId: string, subProjectId: number | null): Area {
  if (subProjectId === null) return areaOf(app, projectId, null)
  const row = app.db.get<AreaRow>(`SELECT * FROM ${AREAS} WHERE sub_project_id = ? AND deleted = 0`, subProjectId)
  if (!row) throw notFound('This sub-project does not exist')
  if (row.project_id !== projectId) throw badRequest('This sub-project belongs to another project')
  return toArea(row)
}

export function isDeleted(app: App, { projectId, subProjectId }: AreaId): boolean {
  return findArea(app, projectId, subProjectId)?.deleted === 1
}

export function isSameArea(a: AreaId, b: AreaId): boolean {
  return a.projectId === b.projectId && a.subProjectId === b.subProjectId
}

export function hasSubProjects(app: App): boolean {
  return app.db.get('SELECT 1 FROM sub_projects WHERE deleted_at IS NULL LIMIT 1') !== undefined
}

/** The main part first, then the sub-projects by name. */
export function areasOfProject(app: App, projectId: string): Area[] {
  return allAreas(app, 'project_id = ?', projectId)
}

/** Registered chats above the thread, nearest first. Null if T3 Code cannot be read. */
export function chatsAbove(app: App, projectId: string, threadId: string): { area: Area; buffers: string[] }[] | null {
  const found: { area: Area; buffers: string[] }[] = []
  for (const area of areasOfProject(app, projectId)) {
    if (area.chat === null) continue
    const buffers = app.t3db.threadsAbove(threadId, area.chat)
    if (buffers === null) return null
    if (buffers !== 'outside') found.push({ area, buffers })
  }
  return found.sort((a, b) => a.buffers.length - b.buffers.length)
}

/** Null if the search for the nearest chat failed. */
export function callerArea(app: App, projectId: string, thread: string): AreaId | null {
  const own = areaOfOrchestrator(app, thread) ?? areaOfDispatcher(app, thread)
  if (own) return isDeleted(app, own) ? mainPart(own.projectId) : own
  const above = chatsAbove(app, projectId, thread)
  return above === null ? null : above[0]?.area ?? mainPart(projectId)
}

/** All areas with a registered chat. */
export function areasWithChat(app: App): (Area & { chat: string })[] {
  return allAreas(app, 'chat IS NOT NULL') as (Area & { chat: string })[]
}

function allAreas(app: App, condition: string, ...values: string[]): Area[] {
  return app.db
    .all<AreaRow>(
      `SELECT * FROM ${AREAS} WHERE deleted = 0 AND ${condition}
       ORDER BY project_id, sub_project_id IS NOT NULL, name COLLATE NOCASE`,
      ...values,
    )
    .map(toArea)
}

/** The area whose chat or dispatcher the thread is now. */
export function areaOfOrchestrator(app: App, threadId: string): Area | undefined {
  const row = app.db.get<AreaRow>(
    `SELECT * FROM ${AREAS} WHERE chat = :thread OR dispatcher = :thread ORDER BY chat IS :thread DESC LIMIT 1`,
    { thread: threadId },
  )
  return row && toArea(row)
}

/** The area of the thread as a dispatcher, also of an earlier one, and also a deleted area. */
export function areaOfDispatcher(app: App, threadId: string): Area | undefined {
  const id = app.db.get<AreaId>(
    'SELECT project_id AS projectId, sub_project_id AS subProjectId FROM dispatchers WHERE thread_id = ?',
    threadId,
  )
  return id && areaOf(app, id.projectId, id.subProjectId)
}

/** The sub-project of the project whose chat or dispatcher the thread is or was. */
export function subProjectOfThread(app: App, projectId: string, threadId: string): SubProjectRef | null {
  const row = app.db.get<SubProjectRef>(
    `SELECT id, name FROM sub_projects WHERE deleted_at IS NULL AND project_id = :project
       AND id IN (SELECT chat_sub_project_id FROM threads WHERE thread_id = :thread
         UNION ALL SELECT sub_project_id FROM dispatchers WHERE thread_id = :thread)`,
    { project: projectId, thread: threadId },
  )
  return row ?? null
}

/** What a notification or a push is about: its ticket, or without one the thread that asked. Null for the main part. */
export function subProjectOfItem(
  app: App,
  { projectId, ticketId, threadId }: { projectId: string; ticketId: number | null; threadId: string | null },
): SubProjectRef | null {
  if (ticketId === null) return threadId === null ? null : subProjectOfThread(app, projectId, threadId)
  const { subProjectId } = areaOfTicket(app, ticketId)
  return subProjectId === null ? null : { id: subProjectId, name: areaOf(app, projectId, subProjectId).name! }
}

/** The area that an agent means if it names none: its own one as the chat or a dispatcher, else the main part. */
export function areaOfCaller(app: App, projectId: string, threadId: string | null): Area {
  const own = threadId === null ? undefined : (areaOfOrchestrator(app, threadId) ?? areaOfDispatcher(app, threadId))
  return own?.projectId === projectId ? own : areaOf(app, projectId, null)
}

/** The only writer of the two columns. Returns false if nothing changed. */
export function saveAreaThreads(app: App, area: AreaId, chat: string | null, dispatcher: string | null): boolean {
  const [table, id] = area.subProjectId === null ? ['projects', area.projectId] : ['sub_projects', area.subProjectId]
  const changed = app.db.run(
    `UPDATE ${table} SET orchestrator_thread_id = :chat, dispatcher_thread_id = :dispatcher
     WHERE id = :id AND (orchestrator_thread_id IS NOT :chat OR dispatcher_thread_id IS NOT :dispatcher)`,
    { chat, dispatcher, id: id! },
  )
  if (changed === 0) return false
  // A question without a ticket shows the sub-project of the thread that asked.
  app.db.changed('questions')
  app.db.changed('notifications')
  return true
}

/** The log names the sub-project. */
export function logFieldsOf({ projectId, subProjectId }: AreaId): { project: string; subProject?: number } {
  return { project: projectId, ...(subProjectId === null ? {} : { subProject: subProjectId }) }
}

/** A sub-ticket has the area of its parent. */
export function areaOfTicket(app: App, ticketId: number): AreaId {
  return app.db.get<AreaId>(
    `SELECT t.project_id AS projectId, COALESCE(t.sub_project_id, parent.sub_project_id) AS subProjectId
     FROM tickets t LEFT JOIN tickets parent ON parent.id = t.parent_id WHERE t.id = ?`,
    ticketId,
  )!
}

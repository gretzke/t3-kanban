import type { App } from './app.ts'
import { logFieldsOf, type Area, type AreaId } from './areas.ts'
import { savedState } from './chats.ts'
import { now } from './db.ts'
import { badRequest, conflict } from './errors.ts'
import { cutToLine } from './input.ts'
import { reportReceivers } from './losses.ts'
import { newReference } from './messages.ts'
import { makeBoardMessagesDue } from './outbox.ts'
import { areaLabel, projectById } from './projects.ts'

/*
 * The saved starts of orchestrator chats. A start is due because of a ticket with a start time, or somebody ordered it.
 * While an order is open, the messages of its area wait for the new chat. chat.ts carries the starts out.
 */

const DAY_MS = 24 * 3_600_000
/** For each project in 24 hours. The user has no limit. */
const MAX_AGENT_ORDERS = 5
const MAX_TITLE = 200

export interface ChatStart {
  id: number
  project_id: string
  sub_project_id: number | null
  ref: string
  title: string
  state: 'requested' | 'starting' | 'started' | 'failed' | 'dropped'
  origin: 'due' | 'user' | 'agent'
  attempt_at: string
}

/** The starts that are not done, the oldest first. */
export function openStarts(app: App): ChatStart[] {
  return app.db.all<ChatStart>("SELECT * FROM chat_starts WHERE state IN ('requested', 'starting') ORDER BY id")
}

/** Without the ones that run already. */
export function hasOrderedChat(app: App): boolean {
  return openStarts(app).some(({ state }) => state === 'requested')
}

export function openStartOf(app: App, { projectId, subProjectId }: AreaId): ChatStart | undefined {
  return openStarts(app).find((start) => start.project_id === projectId && start.sub_project_id === subProjectId)
}

/**
 * In the transaction of the caller, which has read the state of the chats. The registered chat stays until the new one
 * is there, but it gets no message any more. The change event wakes the start.
 */
export function orderChat(app: App, area: Area, origin: 'user' | 'agent'): void {
  if (area.hidden) throw badRequest('The project is archived or deleted in T3 Code')
  if (area.chat !== null && savedState(app, area.chat) === 'live') {
    throw conflict(`${areaLabel(app, area)} has an orchestrator chat. Clear it first.`)
  }
  if (origin === 'agent') checkAgentLimit(app, area.projectId)
  const open = openStartOf(app, area)
  if (open) app.db.run('UPDATE chat_starts SET origin = ? WHERE id = ?', origin, open.id)
  else {
    app.db.run(
      `INSERT INTO chat_starts (project_id, sub_project_id, ref, title, state, origin, attempt_at)
       VALUES (?, ?, ?, ?, 'requested', ?, ?)`,
      area.projectId,
      area.subProjectId,
      newReference(),
      chatTitle(app, area),
      origin,
      now(),
    )
  }
  reportReceivers(app)
  app.log('info', 'chat.ordered', { ...logFieldsOf(area), by: origin })
}

/** A title that starts with a minus would be an option of the t3 command. */
export function chatTitle(app: App, { projectId, name }: Pick<Area, 'projectId' | 'name'>): string {
  const suffix = name === null ? ' orchestrator' : ` ${name} orchestrator`
  const project = cutToLine(projectById(app, projectId).title, MAX_TITLE - suffix.length)
  return (project + suffix).replace(/^[-\s]+/, '')
}

function checkAgentLimit(app: App, projectId: string): void {
  const { count } = app.db.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM chat_starts WHERE project_id = ? AND origin = 'agent' AND attempt_at > ?",
    projectId,
    new Date(Date.now() - DAY_MS).toISOString(),
  )!
  if (count < MAX_AGENT_ORDERS) return
  throw conflict(
    `The board launched ${MAX_AGENT_ORDERS} orchestrators for this project in 24 hours. ` +
      'Use --no-chat, or ask the user to launch the orchestrator on the board.',
  )
}

/** The end of a start. After an order the messages of the area do not wait for it any more. */
export function endStartOfChat(app: App, start: ChatStart, state: 'started' | 'failed' | 'dropped'): void {
  app.db.run('UPDATE chat_starts SET state = ? WHERE id = ?', state, start.id)
  if (start.origin === 'due') return
  makeBoardMessagesDue(app, start.project_id)
  reportReceivers(app)
}

/**
 * Somebody chose, registered or cleared the chat of the area, so no order counts any more, also not one that failed. Its
 * thread stays a normal T3 thread. In the transaction of the caller.
 */
export function dropOrders(app: App, { projectId, subProjectId }: AreaId): void {
  const orders = app.db.all<ChatStart>(
    `SELECT * FROM chat_starts WHERE project_id = ? AND sub_project_id IS ? AND origin <> 'due'
       AND state IN ('requested', 'starting', 'failed')`,
    projectId,
    subProjectId,
  )
  for (const order of orders) endStartOfChat(app, order, 'dropped')
}

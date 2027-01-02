import { setTimeout as sleep } from 'node:timers/promises'
import type { App } from './app.ts'
import { areaOf, areaOfOrchestrator, isSameArea, logFieldsOf, mainPart, type Area } from './areas.ts'
import { chatTitle, endStartOfChat, openStartOf, openStarts, type ChatStart } from './chat-orders.ts'
import { now } from './db.ts'
import { messageOf } from './errors.ts'
import { newChatMessage, newReference, orderedChatMessage, withTokenSaverNotice } from './messages.ts'
import { saveOrchestrator } from './orchestrator.ts'
import { receiverOfTicket, refreshWaitingStarts } from './outbox.ts'
import { areaLabel, projectLabel, showThread, subProjectById } from './projects.ts'
import { tokenSaverLevel } from './token-saver-state.ts'
import { makeLate, makeProjectLate, startsOfProject } from './starts.ts'
import type { T3Calls } from './t3-cli.ts'
import { searchStart } from './t3-db.ts'

/*
 * Starts an orchestrator chat for a project that has none while a due ticket waits, or for a part of a project because
 * the user or an orchestrator ordered it. This is the only place that starts a thread. Each try is saved before the
 * command runs, so that a crash or an unclear result never leads to a second chat.
 */

const HOUR_MS = 3_600_000
/** The most tries for each project in each of these times, without the ones that somebody ordered. */
const LIMITS = [
  { tries: 1, ms: HOUR_MS },
  { tries: 3, ms: 24 * HOUR_MS },
]
/** The thread of a failed try can appear days later, for example after a long sleep. */
const SEARCH_MS = 30 * 24 * HOUR_MS

export interface ChatStarter {
  /** Carries on all open starts that are not running yet, in parallel. */
  followStarts(): Promise<void>
  /** For a due ticket that waits. The schedule runs only one of these at a time. */
  ensureChat(projectId: string): Promise<void>
}

export function createChatStarter(app: App, isStopped: () => boolean): ChatStarter {
  // Only a starting row outside this set can belong to a previous server.
  const running = new Set<number>()

  async function follow({ id, project_id: project }: ChatStart) {
    running.add(id)
    try {
      await followStart(app, id)
    } catch (error) {
      app.log('error', 'schedule.error', { project, error: messageOf(error) })
    } finally {
      running.delete(id)
    }
  }

  return {
    async followStarts() {
      const starts = []
      for (const start of openStarts(app)) {
        if (isStopped()) break
        if (!running.has(start.id)) starts.push(follow(start))
      }
      await Promise.all(starts)
    },
    ensureChat: (projectId) => ensureChat(app, projectId, running),
  }
}

async function followStart(app: App, id: number): Promise<void> {
  const start = startById(app, id)
  if (!isOpen(start)) return
  const area = areaOfStart(app, start)
  const state = stateNow(app, start)
  if (start.state === 'starting') {
    const isOrder = isOrdered(app, start)
    // An order must not stay open in a hidden project, because its sub-project could not be deleted.
    if (!area.hidden || !isOrder) {
      if (state === 'live') return endStart(app, start, 'started')
      if (area.hidden || state === null) return
    }
    await app.t3.waitForOldStart(start.project_id, start.title, start.attempt_at, () => {
      app.log('info', 'chat.waiting-for-process', logOf(start))
    })
    if (isOrder && areaOfStart(app, start).hidden) return endStart(app, start, 'dropped')
    return settle(app, start)
  }
  if (area.hidden || state === 'live') return endStart(app, start, 'dropped')
  if (state === null) return
  for (const failed of failedStarts(app, area)) {
    if ((await adoptThread(app, failed)) !== 'missing') return
  }
  if (await app.connection.isOnline()) await runStart(app, start.project_id, () => beginOrder(app, id), true)
}

/** For a due ticket that waits. */
async function ensureChat(app: App, projectId: string, running: Set<number>): Promise<void> {
  const area = areaOf(app, projectId, null)
  if (area.hidden) return makeProjectLate(app, projectId)
  if (stateForDue(app, area) !== 'gone' || openStartOf(app, area)) return
  for (const failed of failedStarts(app, area)) {
    if ((await adoptThread(app, failed)) !== 'missing') return
  }
  if (isLimitReached(app, projectId)) return makeWaitingLate(app, projectId)
  if (!(await app.connection.isOnline())) return
  let id: number | undefined
  try {
    await runStart(app, projectId, () => {
      const start = beginDue(app, projectId)
      if (start) {
        id = start.id
        running.add(id)
      }
      return start
    }, false)
  } finally {
    if (id !== undefined) running.delete(id)
  }
}

/** The tickets of the project that need the main orchestrator chat. */
function makeWaitingLate(app: App, projectId: string): void {
  app.db.tx(() => {
    for (const { ticket_id: id } of startsOfProject(app, projectId)) if (receiverOfTicket(app, id) === null) makeLate(app, id)
  })
}

function startById(app: App, id: number): ChatStart {
  return app.db.get<ChatStart>('SELECT * FROM chat_starts WHERE id = ?', id)!
}

function isOpen({ state }: ChatStart): boolean {
  return state === 'requested' || state === 'starting'
}

function areaOfStart(app: App, { project_id: projectId, sub_project_id: subProjectId }: ChatStart): Area {
  return areaOf(app, projectId, subProjectId)
}

/**
 * A project without a registered chat needs one as much as one whose chat is gone, except if its dispatcher is there.
 * A settled chat never causes a new one, because only the user decides about that. So it counts as live here. Null if
 * it is not known.
 */
function stateForDue(app: App, { chat, dispatcher }: Area): 'live' | 'gone' | null {
  const states = [chat, dispatcher].map((threadId) => {
    const state = threadId === null ? 'gone' : app.t3db.chatState(threadId)
    return state === 'settled' ? 'live' : state
  })
  if (states.includes('live')) return 'live'
  return states.includes(null) ? null : 'gone'
}

/** Somebody who orders a chat decided to replace a settled one, and the dispatcher ends with the old chat. */
function stateForOrder(app: App, { chat }: Area): 'live' | 'gone' | null {
  if (chat === null) return 'gone'
  const state = app.t3db.chatState(chat)
  return state === 'settled' ? 'gone' : state
}

function stateNow(app: App, start: ChatStart): 'live' | 'gone' | null {
  const area = areaOfStart(app, start)
  return isOrdered(app, start) ? stateForOrder(app, area) : stateForDue(app, area)
}

/** Somebody orders a chat for the area now, with this start or after it failed. */
function isOrdered(app: App, { project_id: projectId, sub_project_id: subProjectId }: ChatStart): boolean {
  const open = openStartOf(app, { projectId, subProjectId })
  return open !== undefined && open.origin !== 'due'
}

/** Runs the command for the start that begin saves, and finds out what became of it. */
async function runStart(app: App, projectId: string, begin: () => ChatStart | null, isOrder: boolean): Promise<void> {
  const unclear = await app.t3.inOnePlace(async (t3) => {
    // Check T3 before spending a limited try for a due ticket. An order can be retried on the board.
    if (!isOrder && !(await t3.listThreads(projectId)).ok) return null
    return tryStart(app, begin, t3)
  }, { isUrgent: isOrder })
  if (unclear) await settle(app, unclear)
}

/** Returns the try if it is not clear whether it started a thread. */
async function tryStart(app: App, begin: () => ChatStart | null, t3: T3Calls): Promise<ChatStart | null> {
  const start = begin()
  if (!start) return null
  app.log('info', 'chat.starting', logOf(start))
  const started = await t3.startThread(start.project_id, start.title, textOf(app, start))
  if (!started.ok) {
    app.log('warn', 'chat.unclear', { ...logOf(start), error: started.error })
    return start
  }
  // Publish the link with the registration. A failed lookup must not lose the chat.
  try {
    await showThread(app, started.data.threadId, t3)
  } finally {
    register(app, start, started.data.threadId)
  }
  return null
}

function textOf(app: App, start: ChatStart): string {
  const { project_id: projectId, sub_project_id: subProjectId, ref } = start
  const label = projectLabel(app, projectId)
  const role = subProjectId === null ? null : subProjectById(app, subProjectId)
  const text = start.origin === 'due'
    ? newChatMessage(label, ref)
    : orderedChatMessage(app.command, areaLabel(app, areaOfStart(app, start)), label, role, ref)
  return withTokenSaverNotice(text, ref, tokenSaverLevel(app, { projectId, subProjectId }))
}

/** After all waits, because the Mac can sleep during them. */
function beginDue(app: App, projectId: string): ChatStart | null {
  return app.db.tx(() => {
    const area = areaOf(app, projectId, null)
    if (area.hidden || stateForDue(app, area) !== 'gone' || openStartOf(app, area)) return null
    if (isLimitReached(app, projectId) || !refreshWaitingStarts(app, projectId)) return null
    // The thread of a failed try can have appeared during the waits. The next check registers it.
    if (failedStarts(app, area).some((failed) => threadOf(app, failed) !== null)) return null
    const attempt = newAttempt(app, projectId)
    if (!attempt) return null
    const id = app.db.insert(
      "INSERT INTO chat_starts (project_id, ref, title, state, attempt_at) VALUES (?, ?, ?, 'starting', ?)",
      projectId,
      attempt.ref,
      chatTitle(app, area),
      attempt.at,
    )
    return startById(app, id)
  })
}

/** After all waits. The user can have chosen a chat in the meantime. */
function beginOrder(app: App, id: number): ChatStart | null {
  return app.db.tx(() => {
    const start = startById(app, id)
    const area = areaOfStart(app, start)
    if (start.state !== 'requested' || area.hidden || stateForOrder(app, area) !== 'gone') return null
    // The next check registers it. One that cannot be the chat of the area does not stop the start.
    if (failedStarts(app, area).some((failed) => isWaitingThread(app, failed))) return null
    const attempt = newAttempt(app, start.project_id)
    if (!attempt) return null
    app.db.run(
      "UPDATE chat_starts SET state = 'starting', ref = ?, attempt_at = ? WHERE id = ?",
      attempt.ref,
      attempt.at,
      id,
    )
    return startById(app, id)
  })
}

function isWaitingThread(app: App, failed: ChatStart): boolean {
  const thread = threadOf(app, failed)
  return thread === undefined || (thread !== null && thread.isLive && canAdopt(app, failed, thread.id, true) !== false)
}

/** Null without the T3 database, because an unclear result could not be cleared up. */
function newAttempt(app: App, projectId: string): { ref: string; at: string } | null {
  const attempt = { ref: newReference(), at: now() }
  return app.t3db.findThread(projectId, attempt.ref, attempt.at) === undefined ? null : attempt
}

/** Finds out whether a try with an unclear result started a thread. */
async function settle(app: App, start: ChatStart): Promise<void> {
  if ((await adoptThread(app, start)) !== 'missing') return
  await sleep(app.config.timing.settleMs)
  if ((await adoptThread(app, start)) !== 'missing') return
  const hasFailed = app.db.tx(() => {
    // Somebody can have chosen a chat, or ordered one instead of the due start.
    const current = startById(app, start.id)
    if (current.state !== 'starting') return false
    endStart(app, current, 'failed')
    if (current.origin === 'due') makeWaitingLate(app, current.project_id)
    return true
  })
  if (hasFailed) app.log('warn', 'chat.failed', logOf(start))
}

/** Null if there is none, undefined if the T3 database cannot be read. */
function threadOf(app: App, start: ChatStart): { id: string; isLive: boolean } | null | undefined {
  return app.t3db.findThread(start.project_id, start.ref, searchStart(start.attempt_at))
}

/**
 * Registers the thread of an earlier try. One that is archived or deleted settles the try too. For an order it must also
 * be able to be the chat of the area. If the thread of a failed try is not, the order starts another one.
 */
async function adoptThread(app: App, start: ChatStart): Promise<'settled' | 'missing' | 'unknown'> {
  const thread = threadOf(app, start)
  if (thread === undefined) return 'unknown'
  if (thread === null) return 'missing'
  // A failed lookup still leaves a thread to register. The user can change it during the lookup.
  if (thread.isLive) {
    try {
      await showThread(app, thread.id)
    } catch (error) {
      app.log('warn', 'chat.lookup-failed', { ...logOf(start), error: messageOf(error) })
    }
  }
  const current = startById(app, start.id)
  if (current.state !== start.state) return 'settled'
  const isForOrder = isOrdered(app, current)
  const isUsable = thread.isLive && canAdopt(app, current, thread.id, isForOrder)
  if (isUsable === null) return 'unknown'
  if (!isUsable) {
    endStart(app, current, 'started')
    return isForOrder && current.state === 'failed' ? 'missing' : 'settled'
  }
  return register(app, current, thread.id) ? 'settled' : 'unknown'
}

/** The user chose the thread of the start for another area in the meantime. */
function isChatElsewhere(app: App, start: ChatStart, threadId: string): boolean {
  const other = areaOfOrchestrator(app, threadId)
  return other?.chat === threadId && !isSameArea(other, areaOfStart(app, start))
}

/** A settled thread still counts for a due ticket. An order needs a live chat. */
function canAdopt(app: App, start: ChatStart, threadId: string, isForOrder: boolean): boolean | null {
  if (isChatElsewhere(app, start, threadId)) return false
  const state = app.t3db.chatState(threadId)
  return state && (state === 'live' || (!isForOrder && state === 'settled'))
}

/**
 * A live chat that was registered in the meantime stays. Returns false if it is not known whether the
 * registered one is live. Then the try stays open, and the next check looks for the thread again.
 */
function register(app: App, start: ChatStart, threadId: string): boolean {
  const isSettled = app.db.tx(() => {
    const current = startById(app, start.id)
    // Somebody chose another chat, or none.
    if (current.state === 'dropped') return true
    const state = stateNow(app, current)
    if (state === null) return false
    endStart(app, current, 'started')
    // A chat is the orchestrator of one area only. For an area that still needs one, the next check starts another.
    const isFree = state === 'gone' && !isChatElsewhere(app, current, threadId)
    if (isFree) saveOrchestrator(app, current.project_id, threadId, current.sub_project_id)
    return true
  })
  app.log('info', isSettled ? 'chat.started' : 'chat.not-registered', { ...logOf(start), thread: threadId })
  return isSettled
}

function endStart(app: App, start: ChatStart, state: 'started' | 'failed' | 'dropped'): void {
  app.db.tx(() => endStartOfChat(app, start, state))
}

function logOf(start: ChatStart): { project: string; subProject?: number } {
  return logFieldsOf({ ...mainPart(start.project_id), subProjectId: start.sub_project_id })
}

/** The failed tries whose thread can still appear. */
function failedStarts(app: App, { projectId, subProjectId }: Area): ChatStart[] {
  return app.db.all<ChatStart>(
    `SELECT * FROM chat_starts WHERE project_id = ? AND sub_project_id IS ? AND state = 'failed' AND attempt_at >= ?
     ORDER BY id`,
    projectId,
    subProjectId,
    new Date(Date.now() - SEARCH_MS).toISOString(),
  )
}

function isLimitReached(app: App, projectId: string): boolean {
  return LIMITS.some(({ tries, ms }) => {
    const { count } = app.db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM chat_starts WHERE project_id = ? AND origin = 'due' AND attempt_at > ?",
      projectId,
      new Date(Date.now() - ms).toISOString(),
    )!
    return count >= tries
  })
}

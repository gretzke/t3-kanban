import { setTimeout as sleep } from 'node:timers/promises'
import type { App } from './app.ts'
import { now } from './db.ts'
import { newChatMessage, newReference } from './messages.ts'
import { saveOrchestrator } from './orchestrator.ts'
import { refreshWaitingStarts } from './outbox.ts'
import { projectById, projectLabel, showThread, type ProjectRow } from './projects.ts'
import { makeProjectLate } from './starts.ts'
import type { T3Calls } from './t3-cli.ts'
import { searchStart } from './t3-db.ts'

/*
 * Starts an orchestrator chat for a project that has none while a due ticket waits. This is the only place
 * that starts a thread. Each try is saved before the command runs, so that a crash or an unclear
 * result never leads to a second chat.
 */

const TITLE = 'Orchestrator'
const HOUR_MS = 3_600_000
/** The most tries for each project in each of these times. */
const LIMITS = [
  { tries: 1, ms: HOUR_MS },
  { tries: 3, ms: 24 * HOUR_MS },
]
/** The thread of a failed try can appear days later, for example after a long sleep. */
const SEARCH_MS = 30 * 24 * HOUR_MS

interface ChatStart {
  id: number
  project_id: string
  ref: string
  attempt_at: string
}

/** Only one call runs at a time. */
export async function ensureChat(app: App, projectId: string): Promise<void> {
  const project = projectById(app, projectId)
  if (project.hidden) return makeProjectLate(app, projectId)
  const state = chatStateOf(app, project)
  const open = startsIn(app, projectId, 'starting')[0]
  if (open && state === 'live') return setState(app, open, 'started')
  if (state !== 'gone') return
  if (open) {
    await app.t3.waitForOldStart(projectId, TITLE, open.attempt_at)
    await settle(app, open)
    return
  }
  for (const failed of failedStarts(app, projectId)) {
    if ((await adoptThread(app, failed)) !== 'missing') return
  }
  if (isLimitReached(app, projectId)) return makeProjectLate(app, projectId)
  if (!(await app.connection.isOnline())) return
  const unclear = await app.t3.inOnePlace((t3) => tryStart(app, projectId, t3))
  if (unclear) await settle(app, unclear)
}

/**
 * A project without a registered chat needs one as much as one whose chat is gone, except if its dispatcher is there.
 * A settled chat never causes a new one, because only the user decides about that. So it counts as live here. Null if
 * it is not known.
 */
function chatStateOf(app: App, project: ProjectRow): 'live' | 'gone' | null {
  const states = [project.orchestrator_thread_id, project.dispatcher_thread_id].map((threadId) => {
    const state = threadId === null ? 'gone' : app.t3db.chatState(threadId)
    return state === 'settled' ? 'live' : state
  })
  if (states.includes('live')) return 'live'
  return states.includes(null) ? null : 'gone'
}

/** Returns the try if it is not clear whether it started a thread. */
async function tryStart(app: App, projectId: string, t3: T3Calls): Promise<ChatStart | null> {
  const listed = await t3.listThreads(projectId)
  if (!listed.ok) return null
  const start = beginStart(app, projectId)
  if (!start) return null
  const started = await t3.startThread(projectId, TITLE, newChatMessage(projectLabel(app, projectId), start.ref))
  if (!started.ok) {
    app.log('warn', 'chat.unclear', { project: projectId, error: started.error })
    return start
  }
  // The registration does not wait for the link.
  if (register(app, start, started.data.threadId)) void showThread(app, started.data.threadId).catch(() => {})
  return null
}

/** After all waits, because the Mac can sleep during them. */
function beginStart(app: App, projectId: string): ChatStart | null {
  return app.db.tx(() => {
    const project = projectById(app, projectId)
    if (project.hidden || chatStateOf(app, project) !== 'gone') return null
    if (isLimitReached(app, projectId) || !refreshWaitingStarts(app, projectId)) return null
    // The thread of a failed try can have appeared during the waits. The next check registers it.
    if (failedStarts(app, projectId).some((failed) => threadOf(app, failed) !== null)) return null
    const ref = newReference()
    const attemptAt = now()
    // Without the T3 database an unclear result could not be cleared up.
    if (app.t3db.findThread(projectId, ref, attemptAt) === undefined) return null
    const id = app.db.insert(
      "INSERT INTO chat_starts (project_id, ref, state, attempt_at) VALUES (?, ?, 'starting', ?)",
      projectId,
      ref,
      attemptAt,
    )
    return { id, project_id: projectId, ref, attempt_at: attemptAt }
  })
}

/** Finds out whether a try with an unclear result started a thread. */
async function settle(app: App, start: ChatStart): Promise<void> {
  if ((await adoptThread(app, start)) !== 'missing') return
  await sleep(app.config.timing.settleMs)
  if ((await adoptThread(app, start)) !== 'missing') return
  app.db.tx(() => {
    setState(app, start, 'failed')
    makeProjectLate(app, start.project_id)
  })
  app.log('warn', 'chat.failed', { project: start.project_id })
}

/** Null if there is none, undefined if the T3 database cannot be read. */
function threadOf(app: App, start: ChatStart): { id: string; isLive: boolean } | null | undefined {
  return app.t3db.findThread(start.project_id, start.ref, searchStart(start.attempt_at))
}

/** Registers the thread of an earlier try. One that is archived or deleted settles the try too. */
async function adoptThread(app: App, start: ChatStart): Promise<'settled' | 'missing' | 'unknown'> {
  const thread = threadOf(app, start)
  if (thread === undefined) return 'unknown'
  if (thread === null) return 'missing'
  if (!thread.isLive) {
    setState(app, start, 'started')
    return 'settled'
  }
  if (!register(app, start, thread.id)) return 'unknown'
  await showThread(app, thread.id)
  return 'settled'
}

/**
 * A live chat that was registered in the meantime stays. Returns false if it is not known whether the
 * registered one is live. Then the try stays open, and the next check looks for the thread again.
 */
function register(app: App, start: ChatStart, threadId: string): boolean {
  const isSettled = app.db.tx(() => {
    const state = chatStateOf(app, projectById(app, start.project_id))
    if (state === null) return false
    setState(app, start, 'started')
    if (state === 'gone') saveOrchestrator(app, start.project_id, threadId)
    return true
  })
  app.log('info', isSettled ? 'chat.started' : 'chat.not-registered', { project: start.project_id, thread: threadId })
  return isSettled
}

function setState(app: App, start: ChatStart, state: 'started' | 'failed'): void {
  app.db.run('UPDATE chat_starts SET state = ? WHERE id = ?', state, start.id)
}

function startsIn(app: App, projectId: string, state: 'starting' | 'failed'): ChatStart[] {
  return app.db.all<ChatStart>('SELECT * FROM chat_starts WHERE project_id = ? AND state = ? ORDER BY id', projectId, state)
}

/** The failed tries whose thread can still appear. */
function failedStarts(app: App, projectId: string): ChatStart[] {
  const limit = new Date(Date.now() - SEARCH_MS).toISOString()
  return startsIn(app, projectId, 'failed').filter((start) => start.attempt_at >= limit)
}

function isLimitReached(app: App, projectId: string): boolean {
  return LIMITS.some(({ tries, ms }) => {
    const { count } = app.db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_starts WHERE project_id = ? AND attempt_at > ?',
      projectId,
      new Date(Date.now() - ms).toISOString(),
    )!
    return count >= tries
  })
}

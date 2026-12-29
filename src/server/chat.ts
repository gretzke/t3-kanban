import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { App } from './app.ts'
import { newChatMessage } from './messages.ts'
import { saveOrchestrator } from './orchestrator.ts'
import { hasWaitingStarts } from './outbox.ts'
import { projectById, projectLabel, showThread, type ProjectRow } from './projects.ts'
import { makeProjectLate } from './starts.ts'
import type { T3Calls } from './t3-cli.ts'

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
const CLOCK_TOLERANCE_MS = 5000

interface ChatStart {
  id: number
  project_id: string
  ref: string
  attempt_at: string
}

/** Only one call runs at a time. */
export async function ensureChat(app: App, projectId: string, time: Date): Promise<void> {
  const project = projectById(app, projectId)
  if (project.hidden) return makeProjectLate(app, projectId)
  if (!needsChat(app, project)) return
  const open = startsIn(app, projectId, 'starting')[0]
  if (open) {
    await app.t3.waitForOldStart(projectId, TITLE, open.attempt_at)
    await settle(app, open)
    return
  }
  for (const failed of startsIn(app, projectId, 'failed')) {
    if ((await adoptThread(app, failed)) !== 'missing') return
  }
  if (isLimitReached(app, projectId, time)) return makeProjectLate(app, projectId)
  if (!(await app.connection.isOnline())) return
  const unclear = await app.t3.inOnePlace((t3) => tryStart(app, projectId, time, t3))
  if (unclear) await settle(app, unclear)
}

/** A chat that T3 Code does not know, or an unreadable T3 database, is no reason for a new one. */
function needsChat(app: App, project: ProjectRow): boolean {
  const threadId = project.orchestrator_thread_id
  return threadId === null || app.t3db.chatState(threadId) === 'gone'
}

/** Returns the try if it is not clear whether it started a thread. */
async function tryStart(app: App, projectId: string, time: Date, t3: T3Calls): Promise<ChatStart | null> {
  const listed = await t3.listThreads(projectId)
  if (!listed.ok) return null
  const start = beginStart(app, projectId, time)
  if (!start) return null
  const started = await t3.startThread(projectId, TITLE, newChatMessage(projectLabel(app, projectId), start.ref))
  if (!started.ok) {
    app.log('warn', 'chat.unclear', { project: projectId, error: started.error })
    return start
  }
  register(app, start, started.data.threadId)
  // The registration does not wait for the link.
  void showThread(app, started.data.threadId).catch(() => {})
  return null
}

function beginStart(app: App, projectId: string, time: Date): ChatStart | null {
  return app.db.tx(() => {
    const project = projectById(app, projectId)
    if (project.hidden || !needsChat(app, project) || !hasWaitingStarts(app, projectId)) return null
    const ref = `kb-${randomBytes(6).toString('hex')}`
    const attemptAt = time.toISOString()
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

/** Registers the thread of an earlier try. One that is archived or deleted settles the try too. */
async function adoptThread(app: App, start: ChatStart): Promise<'settled' | 'missing' | 'unknown'> {
  const since = new Date(Date.parse(start.attempt_at) - CLOCK_TOLERANCE_MS).toISOString()
  const thread = app.t3db.findThread(start.project_id, start.ref, since)
  if (thread === undefined) return 'unknown'
  if (thread === null) return 'missing'
  if (!thread.isLive) {
    setState(app, start, 'started')
    return 'settled'
  }
  register(app, start, thread.id)
  await showThread(app, thread.id)
  return 'settled'
}

/** A chat that was registered in the meantime stays. */
function register(app: App, start: ChatStart, threadId: string): void {
  app.db.tx(() => {
    setState(app, start, 'started')
    if (needsChat(app, projectById(app, start.project_id))) saveOrchestrator(app, start.project_id, threadId)
  })
  app.log('info', 'chat.started', { project: start.project_id, thread: threadId })
}

function setState(app: App, start: ChatStart, state: 'started' | 'failed'): void {
  app.db.run('UPDATE chat_starts SET state = ? WHERE id = ?', state, start.id)
}

function startsIn(app: App, projectId: string, state: 'starting' | 'failed'): ChatStart[] {
  return app.db.all<ChatStart>('SELECT * FROM chat_starts WHERE project_id = ? AND state = ? ORDER BY id', projectId, state)
}

function isLimitReached(app: App, projectId: string, time: Date): boolean {
  return LIMITS.some(({ tries, ms }) => {
    const { count } = app.db.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM chat_starts WHERE project_id = ? AND attempt_at > ?',
      projectId,
      new Date(time.getTime() - ms).toISOString(),
    )!
    return count >= tries
  })
}

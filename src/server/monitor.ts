import type { ThreadState } from '../shared/types.ts'
import type { App } from './app.ts'
import { now } from './db.ts'
import { messageOf } from './errors.ts'
import { notifyTicket } from './notifications.ts'
import { latestPickup, type PickupRow } from './pickups.ts'
import { showThread, threadLink } from './projects.ts'
import { hasOpenQuestion } from './questions.ts'
import type { T3Thread } from './t3-cli.ts'
import type { LatestRun } from './t3-db.ts'
import { ticketsOfThread, type TicketRow } from './tickets.ts'

const RUNNING = ['queued', 'preparing', 'starting', 'running']
const ENDED = ['completed', 'idle', 'interrupted', 'cancelled', 'rolled_back', 'failed']

/** Returns the check that keeps the thread state of all open tickets up to date. */
export function createMonitor(app: App): () => void {
  const shownAt = new Map<string, number>()

  /** The t3 command is slow, so it runs only once per interval and thread. */
  function check(threadId: string): void {
    if (Date.now() - (shownAt.get(threadId) ?? 0) < app.config.timing.showMs) return
    shownAt.set(threadId, Date.now())
    checkWithCommand(app, threadId).catch((error) =>
      app.log('error', 'monitor.error', { thread: threadId, error: messageOf(error) }),
    )
  }

  return () => {
    const threadIds = app.db
      .all<{ thread_id: string }>(
        "SELECT DISTINCT thread_id FROM tickets WHERE status IN ('todo', 'in_progress') AND thread_id IS NOT NULL",
      )
      .map((row) => row.thread_id)
    for (const threadId of shownAt.keys()) if (!threadIds.includes(threadId)) shownAt.delete(threadId)
    if (threadIds.length === 0) return

    const runs = app.t3db.latestRuns(threadIds)
    for (const threadId of threadIds) {
      const run = runs?.get(threadId)
      const state = run ? stateOfRun(run) : null
      if (state) setThreadState(app, threadId, state)
      const isKnown = state !== null || ticketsOfThread(app, threadId).every((ticket) => hasReported(ticket, run))
      if (!isKnown || threadLink(app, threadId) === null) check(threadId)
    }
  }
}

function stateOfRun(run: LatestRun): ThreadState | null {
  if (run.pending) return 'needs_input'
  return run.status !== null && RUNNING.includes(run.status) ? 'running' : null
}

/** The end of this run is already on the ticket. */
function hasReported(ticket: TicketRow, run: LatestRun | undefined): boolean {
  const isEnded = ticket.thread_state === 'ended' || ticket.thread_state === 'failed'
  return isEnded && run !== undefined && ticket.thread_run_id === run.runId
}

async function checkWithCommand(app: App, threadId: string): Promise<void> {
  const askedAt = now()
  const shown = await showThread(app, threadId)
  if (!shown.ok) return
  const thread = shown.data
  if (thread.pendingRequestCount > 0) return setThreadState(app, threadId, 'needs_input')
  // `waiting` means that the thread waits for its own delegates.
  if (thread.status === 'waiting' || RUNNING.includes(thread.status)) return setThreadState(app, threadId, 'running')
  const isQuiet = Date.now() - Date.parse(thread.updatedAt) > app.config.timing.graceMs
  if (!ENDED.includes(thread.status) || !isQuiet) return
  if (hasOpenQuestion(app, threadId)) setThreadState(app, threadId, 'waiting_answer')
  else reportEnd(app, thread, askedAt)
}

function setThreadState(app: App, threadId: string, state: ThreadState): void {
  app.db.tx(() => {
    for (const ticket of ticketsOfThread(app, threadId)) {
      if (ticket.thread_state === state) continue
      app.db.run('UPDATE tickets SET thread_state = ?, thread_error = NULL WHERE id = ?', state, ticket.id)
      app.db.changed('tickets', ticket.key)
      app.log('info', 'thread.state', { key: ticket.key, state })
    }
  })
}

function reportEnd(app: App, thread: T3Thread, askedAt: string): void {
  const state = thread.status === 'failed' ? 'failed' : 'ended'
  const error = state === 'failed' ? thread.error : null
  app.db.tx(() => {
    for (const ticket of ticketsOfThread(app, thread.threadId)) {
      if (ticket.thread_state === state && ticket.thread_run_id === thread.latestRunId) continue
      // A resume that arrived after the question started a new run.
      const pickup = latestPickup(app, ticket.id)
      if (pickup?.state === 'started' && pickup.updated_at >= askedAt) continue
      app.db.run(
        'UPDATE tickets SET thread_state = ?, thread_error = ?, thread_run_id = ? WHERE id = ?',
        state,
        error,
        thread.latestRunId,
        ticket.id,
      )
      app.db.changed('tickets', ticket.key)
      app.log('info', 'thread.state', { key: ticket.key, state })
      notifyEnd(app, ticket, pickup, state, error)
    }
  })
}

function notifyEnd(
  app: App,
  ticket: TicketRow,
  pickup: PickupRow | undefined,
  state: 'ended' | 'failed',
  error: string | null,
): void {
  // The user already ordered the next run of this thread.
  if (pickup?.state === 'queued' || pickup?.state === 'starting') return
  const failed = error ? `Thread failed: ${error}` : 'Thread failed'
  notifyTicket(
    app,
    ticket,
    'thread_ended',
    `${ticket.status_changed_at}:${pickup?.id ?? 0}`,
    state === 'failed' ? failed : 'Thread ended',
  )
}

import type { App } from './app.ts'
import { ensureChat, followStarts } from './chat.ts'
import { messageOf } from './errors.ts'
import { addTicketItem, factsOf, lastMessageState, refreshWaitingStarts } from './outbox.ts'
import { projectById } from './projects.ts'
import { stepOf } from './start-step.ts'
import {
  addOnlineTime,
  applyStep,
  hasStartsInTime,
  makeLate,
  makeProjectLate,
  projectsWithStarts,
  startsOfProject,
  type StartRow,
} from './starts.ts'
import { RANK, reportTicket, SELECT_TICKET, startTicket, ticketById, type TicketRow } from './tickets.ts'

/*
 * Tickets with a start time. At that time a ticket moves to Todo, and the outbox tells the orchestrator chat.
 * Then the server follows it until somebody claims it or moves it.
 */

const SAMPLE_MS = 60_000
/** A longer gap between two samples means that the Mac was asleep. */
const MAX_SAMPLE_GAP_MS = 3 * SAMPLE_MS

export interface Schedule {
  /** Never rejects. */
  check(time: Date): Promise<void>
  stop(): void
}

export function createSchedule(app: App): Schedule {
  let isStopped = false
  let isSampling = false
  let isFollowing = false
  let lastSample: { at: number; isOnline: boolean } | null = null

  async function countOnlineTime(time: Date): Promise<void> {
    if (isSampling) return
    if (!hasStartsInTime(app)) {
      lastSample = null
      return
    }
    const at = time.getTime()
    if (lastSample && Math.abs(at - lastSample.at) < SAMPLE_MS) return
    isSampling = true
    try {
      const isOnline = await app.connection.isOnline()
      if (isStopped) return
      const gap = lastSample ? at - lastSample.at : 0
      if (isOnline && lastSample?.isOnline && gap > 0 && gap <= MAX_SAMPLE_GAP_MS) addOnlineTime(app, gap)
      lastSample = { at, isOnline }
    } finally {
      isSampling = false
    }
  }

  async function follow(time: Date): Promise<void> {
    if (isFollowing) return
    isFollowing = true
    try {
      const seen = new Set<number>()
      const hasStopped = () => isStopped
      await followStarts(app, seen, hasStopped)
      const projects = projectsWithStarts(app)
      for (const id of projects) await guarded(app, id, () => followProject(app, id, time))
      for (const id of projects) {
        if (isStopped) return
        await guarded(app, id, async () => {
          if (refreshWaitingStarts(app, id)) await ensureChat(app, id)
        })
      }
      // Somebody can have ordered a chat in the meantime, and such a check does not run twice at a time.
      await followStarts(app, seen, hasStopped)
    } finally {
      isFollowing = false
    }
  }

  return {
    async check(time) {
      if (isStopped) return
      try {
        startDue(app, time)
        await Promise.all([countOnlineTime(time), follow(time)])
      } catch (error) {
        logError(app, error)
      }
    },
    stop() {
      isStopped = true
    },
  }
}

/** An error in one project does not stop the others. */
async function guarded(app: App, project: string, work: () => void | Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    logError(app, error, project)
  }
}

function logError(app: App, error: unknown, project?: string): void {
  app.log('error', 'schedule.error', { project, error: messageOf(error) })
}

/** Moves the tickets whose start time has come to Todo, however late. */
export function startDue(app: App, time: Date): void {
  const limit = time.toISOString()
  const projects = app.db.all<{ id: string }>(
    'SELECT DISTINCT project_id AS id FROM tickets WHERE start_at IS NOT NULL AND start_at <= ?',
    limit,
  )
  for (const { id } of projects) {
    try {
      const count = app.db.tx(() => {
        const due = app.db.all<TicketRow>(
          `${SELECT_TICKET} WHERE t.project_id = ? AND t.start_at <= ? ORDER BY ${RANK}, t.start_at, t.id`,
          id,
          limit,
        )
        for (const ticket of due) startTicket(app, ticket)
        return due.length
      })
      app.log('info', 'tickets.started', { project: id, count })
    } catch (error) {
      logError(app, error, id)
    }
  }
}

function followProject(app: App, projectId: string, time: Date): void {
  app.db.tx(() => {
    if (projectById(app, projectId).hidden) makeProjectLate(app, projectId)
    for (const start of startsOfProject(app, projectId)) if (!start.decided) followStart(app, start, time)
  })
}

function followStart(app: App, start: StartRow, time: Date): void {
  const state = lastMessageState(app, start.ticket_id)
  if (state === 'failed' || state === 'uncertain') makeLate(app, start.ticket_id)
  const facts = state === 'sent' ? factsOf(app, start) : null
  if (!facts) return
  const step = stepOf(facts, time)
  applyStep(app, start.ticket_id, step)
  if (step === 'send') {
    addTicketItem(app, ticketById(app, start.ticket_id)!)
    // The change event also wakes the outbox.
    reportTicket(app, { id: start.ticket_id, key: start.key })
  }
}

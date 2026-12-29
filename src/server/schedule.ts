import type { App } from './app.ts'
import { ensureChat } from './chat.ts'
import { messageOf } from './errors.ts'
import { addTicketItem, factsOf, hasWaitingStarts, lastMessageState } from './outbox.ts'
import { projectById } from './projects.ts'
import {
  addOnlineTime,
  decideStart,
  hasStartsInTime,
  makeLate,
  makeProjectLate,
  MAX_SENDS,
  projectsWithStarts,
  startsOfProject,
  type StartRow,
} from './starts.ts'
import { ACTIVE_STATUSES, type Turn } from './t3-db.ts'
import { reportTicket, SELECT_TICKET, startTicket, type TicketRow } from './tickets.ts'

/*
 * Tickets with a start time. At that time a ticket moves to Todo, and the outbox tells the orchestrator chat.
 * Then the server follows it until somebody claims it or moves it.
 */

const MINUTE_MS = 60_000
/** After the failed turn number 1, 2, 3 and 4. */
const PAUSES_MS = [1, 5, 30, 120].map((minutes) => minutes * MINUTE_MS)
const RESET_DELAY_MS = 5 * MINUTE_MS
const SAMPLE_MS = MINUTE_MS
/** A longer gap between two samples means that the Mac was asleep. */
const MAX_SAMPLE_GAP_MS = 3 * MINUTE_MS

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
      const projects = projectsWithStarts(app)
      for (const id of projects) await guarded(app, id, () => followProject(app, id, time))
      for (const id of projects) {
        if (isStopped) return
        await guarded(app, id, async () => {
          if (hasWaitingStarts(app, id)) await ensureChat(app, id, time)
        })
      }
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
          `${SELECT_TICKET} WHERE t.project_id = ? AND t.start_at <= ? ORDER BY t.start_at, t.id`,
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

/** What is known about the last message of a started ticket that arrived. */
export interface StartFacts {
  /** All sends of this start. */
  sends: number
  /** The messages that arrived, so also the number of the turn. */
  arrivals: number
  sentAt: string
  /** 'none' if the chat has no such turn. Null if the T3 database cannot be read. */
  turn: Turn | 'none' | null
  chat: 'live' | 'gone' | null
}

/** What to do about a started ticket that nobody took. The first condition that is true counts. */
export function stepOf(facts: StartFacts, time: Date): 'wait' | 'decided' | 'send' | 'late' {
  const { turn, chat, sends, arrivals } = facts
  if (turn === null) return 'wait'
  if (turn === 'none') {
    if (chat !== 'gone') return 'wait'
  } else {
    if (turn.status === 'completed' || turn.status === 'rolled_back' || turn.status === 'cancelled') return 'decided'
    if (turn.status === 'interrupted' && turn.isStopped) return 'decided'
    if (ACTIVE_STATUSES.includes(turn.status)) return 'wait'
    if (turn.status !== 'failed' && turn.status !== 'interrupted') return 'wait'
    if (turn.willResume) return 'wait'
  }
  if (sends >= MAX_SENDS) return 'late'
  const { endedAt, resetAt } = turn === 'none' ? { endedAt: null, resetAt: null } : turn
  const pause = PAUSES_MS[Math.min(arrivals, PAUSES_MS.length) - 1]!
  const next = Math.max(
    Date.parse(endedAt ?? facts.sentAt) + pause,
    resetAt === null ? 0 : Date.parse(resetAt) + RESET_DELAY_MS,
  )
  return time.getTime() >= next ? 'send' : 'wait'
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
  if (step === 'decided') decideStart(app, start.ticket_id)
  if (step === 'late') makeLate(app, start.ticket_id)
  if (step === 'send') {
    addTicketItem(app, { id: start.ticket_id, project_id: start.project_id })
    // The change event also wakes the outbox.
    reportTicket(app, { id: start.ticket_id, key: start.key })
  }
}

import { setTimeout as sleep } from 'node:timers/promises'
import type { Pickup, PickupState } from '../shared/types.ts'
import type { App } from './app.ts'
import type { Model } from './config.ts'
import { now } from './db.ts'
import { deliveryOf, planResume } from './deliveries.ts'
import { messageOf } from './errors.ts'
import { startMessage } from './messages.ts'
import { notifyTicket } from './notifications.ts'
import { projectById } from './projects.ts'
import type { ListedThread } from './t3-cli.ts'
import { isActive, startingConflict, ticketById, ticketByKey, type TicketRow } from './tickets.ts'

const CLOCK_TOLERANCE_MS = 5000
const THREAD_TITLE_LENGTH = 100
const CLAIM_CHECK_MS = 100

export interface PickupRow {
  id: number
  ticket_id: number
  mode: 'start' | 'resume'
  state: PickupState
  thread_id: string | null
  attempt_at: string | null
  error: string | null
  updated_at: string
}

export function toPickup(app: App, row: PickupRow): Pickup {
  return { state: row.state, error: row.error, delivery: deliveryOf(app, 'pickup_id', row.id) }
}

export function latestPickup(app: App, ticketId: number): PickupRow | undefined {
  return app.db.get<PickupRow>('SELECT * FROM pickups WHERE ticket_id = ? ORDER BY id DESC LIMIT 1', ticketId)
}

export function pickupById(app: App, id: number): PickupRow | undefined {
  return app.db.get<PickupRow>('SELECT * FROM pickups WHERE id = ?', id)
}

/** Plans a start or a resume. Only actions of the user call it. It runs in the transaction of the caller. */
export function queuePickup(app: App, ticketId: number): void {
  const ticket = ticketById(app, ticketId)!
  const state = latestPickup(app, ticketId)?.state
  if (state === 'queued' || state === 'starting') return
  if (ticket.thread_id && (ticket.thread_state === 'running' || ticket.thread_state === 'needs_input')) return
  const time = now()
  app.db.run(
    `INSERT INTO pickups (ticket_id, mode, state, thread_id, created_at, updated_at)
     VALUES (?, ?, 'queued', ?, ?, ?)`,
    ticketId,
    ticket.thread_id ? 'resume' : 'start',
    ticket.thread_id,
    time,
    time,
  )
  app.db.changed('tickets', ticket.key)
}

export function cancelQueuedPickup(app: App, ticketId: number): void {
  const cancelled = app.db.run(
    "UPDATE pickups SET state = 'cancelled', updated_at = ? WHERE ticket_id = ? AND state = 'queued'",
    now(),
    ticketId,
  )
  if (cancelled === 0) return
  cancelWaitingDeliveries(app, ticketId)
  app.db.changed('tickets', ticketById(app, ticketId)!.key)
}

/** Comments that waited for a thread that did not start. The next thread reads them in the ticket. */
function cancelWaitingDeliveries(app: App, ticketId: number): void {
  app.db.run(
    `UPDATE deliveries SET state = 'cancelled', updated_at = ?
     WHERE thread_id IS NULL AND state = 'pending'
       AND comment_id IN (SELECT id FROM comments WHERE ticket_id = ?)`,
    now(),
    ticketId,
  )
}

export function setPickupState(app: App, pickup: PickupRow, state: PickupState, error: string | null = null): void {
  app.db.run('UPDATE pickups SET state = ?, error = ?, updated_at = ? WHERE id = ?', state, error, now(), pickup.id)
  const ticket = ticketById(app, pickup.ticket_id)!
  app.db.changed('tickets', ticket.key)
  app.log(state === 'failed' ? 'warn' : 'info', `pickup.${state}`, {
    key: ticket.key,
    mode: pickup.mode,
    ...(error === null ? {} : { error }),
  })
}

/** Runs in the transaction of the caller. */
export function markStarted(app: App, pickup: PickupRow, threadId: string): void {
  app.db.run('UPDATE pickups SET thread_id = ? WHERE id = ?', threadId, pickup.id)
  const ticket = ticketById(app, pickup.ticket_id)!
  app.db.run(
    'UPDATE tickets SET thread_id = ?, thread_state = ?, thread_error = NULL WHERE id = ?',
    threadId,
    isActive(ticket.status) ? 'running' : null,
    ticket.id,
  )
  app.db.run(
    `UPDATE deliveries SET thread_id = ?
     WHERE thread_id IS NULL AND comment_id IN (SELECT id FROM comments WHERE ticket_id = ?)`,
    threadId,
    ticket.id,
  )
  app.db.run('INSERT OR IGNORE INTO threads (thread_id, seen_at) VALUES (?, ?)', threadId, now())
  setPickupState(app, pickup, 'started')
}

/** Runs in the transaction of the caller. */
export function markFailed(app: App, pickup: PickupRow, error: string): void {
  setPickupState(app, pickup, 'failed', error)
  cancelWaitingDeliveries(app, pickup.ticket_id)
  const ticket = ticketById(app, pickup.ticket_id)!
  const attempt = `${pickup.id}:${pickup.attempt_at ?? 'none'}`
  notifyTicket(app, ticket, 'pickup_failed', attempt, `Could not start: ${error}`)
}

/**
 * Waits while a thread starts for the ticket, because the new thread can claim it before the t3
 * command has printed the thread id.
 */
export async function waitWhileStarting(app: App, key: string, threadId: string | null): Promise<void> {
  const deadline = Date.now() + app.config.timing.claimWaitMs
  for (;;) {
    const ticket = ticketByKey(app, key)
    if (threadId !== null && ticket.thread_id === threadId) return
    if (latestPickup(app, ticket.id)?.state !== 'starting') return
    if (Date.now() >= deadline) throw startingConflict(ticket.key)
    await sleep(CLAIM_CHECK_MS)
  }
}

export interface Dispatcher {
  /** Starts queued pickups while their project has a free slot. */
  dispatch(): void
  /** Finds out what happened to the starts of an earlier server process. */
  recover(): void
}

export function createDispatcher(app: App): Dispatcher {
  return {
    dispatch() {
      const projects = app.db.all<{ id: string; hidden: number }>(
        `SELECT DISTINCT p.id, p.hidden FROM pickups
         JOIN tickets t ON t.id = ticket_id JOIN projects p ON p.id = t.project_id
         WHERE state = 'queued'`,
      )
      for (const project of projects) dispatchProject(app, project.id, project.hidden === 1)
    },
    recover() {
      const starting = app.db.all<PickupRow>("SELECT * FROM pickups WHERE state = 'starting' AND mode = 'start'")
      for (const pickup of starting) inBackground(app, pickup, recoverStart(app, pickup))
    },
  }
}

function inBackground(app: App, pickup: PickupRow, work: Promise<void>): void {
  work.catch((error) => app.log('error', 'pickup.error', { pickup: pickup.id, error: messageOf(error) }))
}

function dispatchProject(app: App, projectId: string, hidden: boolean): void {
  for (;;) {
    if (!hidden && usedSlots(app, projectId) >= app.config.maxRunningPerProject) return
    const pickup = nextQueued(app, projectId)
    if (!pickup) return
    if (hidden) {
      app.db.tx(() => markFailed(app, pickup, 'The project is archived or deleted in T3 Code'))
    } else {
      begin(app, pickup)
    }
  }
}

function nextQueued(app: App, projectId: string): PickupRow | undefined {
  return app.db.get<PickupRow>(
    `SELECT pickups.* FROM pickups JOIN tickets t ON t.id = ticket_id
     WHERE state = 'queued' AND project_id = ?
     ORDER BY t.status = 'in_progress' DESC, position LIMIT 1`,
    projectId,
  )
}

/** Tickets whose picked-up thread starts or works. */
function usedSlots(app: App, projectId: string): number {
  return app.db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM tickets t
     JOIN pickups p ON p.id = (SELECT MAX(id) FROM pickups WHERE ticket_id = t.id)
     WHERE t.project_id = ? AND t.status IN ('todo', 'in_progress')
       AND (p.state = 'starting' OR (p.state = 'started' AND p.thread_id = t.thread_id
         AND t.thread_state IN ('running', 'needs_input')))`,
    projectId,
  )!.count
}

function begin(app: App, queued: PickupRow): void {
  const pickup = app.db.tx(() => {
    app.db.run('UPDATE pickups SET attempt_at = ? WHERE id = ?', now(), queued.id)
    setPickupState(app, queued, 'starting')
    if (queued.mode === 'resume') planResume(app, queued.id, queued.thread_id!)
    return pickupById(app, queued.id)!
  })
  // The delivery worker sends the message of a resume.
  if (pickup.mode === 'start') inBackground(app, pickup, start(app, pickup))
}

async function start(app: App, pickup: PickupRow): Promise<void> {
  const ticket = ticketById(app, pickup.ticket_id)!
  if (firstAttempt(app, pickup.ticket_id, 'failed') !== null) {
    const late = await findStartedThread(app, pickup, 1)
    if (late) return adopt(app, pickup, late)
  }
  const title = `${ticket.key} ${ticket.title.slice(0, THREAD_TITLE_LENGTH)}`
  const message = startMessage(app.command, ticket.key)
  const result = await app.t3.startThread(ticket.project_id, title, modelFor(app, ticket), message)
  if (result.ok) return adopt(app, pickup, result.data)
  const thread = await findStartedThread(app, pickup, 2)
  if (thread) return adopt(app, pickup, thread)
  finish(app, pickup, (current) => markFailed(app, current, result.error))
}

/** T3 Code uses the default model of the project itself, if there is one. */
function modelFor(app: App, ticket: TicketRow): Model | null {
  return projectById(app, ticket.project_id).default_model_json ? null : app.config.defaultModel
}

async function recoverStart(app: App, pickup: PickupRow): Promise<void> {
  const ticket = ticketById(app, pickup.ticket_id)!
  await app.t3.waitForOldStart(ticket.project_id, ticket.key, pickup.attempt_at!)
  const thread = await findStartedThread(app, pickup, 2)
  if (thread) return adopt(app, pickup, thread)
  finish(app, pickup, (current) => setPickupState(app, current, 'queued'))
}

function adopt(app: App, pickup: PickupRow, threadId: string): void {
  finish(app, pickup, (current) => markStarted(app, current, threadId))
}

/** Saves the result, unless the user deleted the ticket in the meantime. */
function finish(app: App, pickup: PickupRow, save: (current: PickupRow) => void): void {
  app.db.tx(() => {
    const current = pickupById(app, pickup.id)
    if (current?.state === 'starting') save(current)
  })
}

/**
 * Looks for the thread of a start with an unclear result. The thread is absent only after the
 * given number of successful lists without a match.
 */
async function findStartedThread(app: App, pickup: PickupRow, lists: number): Promise<string | null> {
  const { settleMs, recheckMs } = app.config.timing
  for (let absent = 0; ; ) {
    const ticket = ticketById(app, pickup.ticket_id)
    if (!ticket) return null
    const result = await app.t3.listThreads(ticket.project_id)
    if (result.ok) {
      const match = matchingThread(app, ticket, result.data)
      if (match) return match
      if (++absent === lists) return null
      await sleep(settleMs)
    } else {
      const error = `Checking whether the thread started: ${result.error}`
      finish(app, pickup, (current) => setPickupState(app, current, 'starting', error))
      await sleep(recheckMs)
    }
  }
}

function matchingThread(app: App, ticket: TicketRow, threads: ListedThread[]): string | undefined {
  const since = Date.parse(firstAttempt(app, ticket.id, 'starting') ?? now()) - CLOCK_TOLERANCE_MS
  const known = new Set(
    app.db
      .all<{ thread_id: string | null }>('SELECT thread_id FROM pickups WHERE ticket_id = ?', ticket.id)
      .map((row) => row.thread_id),
  )
  const matches = threads
    .filter((thread) => thread.title.startsWith(`${ticket.key} `) && Date.parse(thread.createdAt) >= since)
    .filter((thread) => !known.has(thread.threadId))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  return (matches.find((thread) => thread.createdBy === 'agent') ?? matches[0])?.threadId
}

/** Time of the oldest start without a thread, since the last start that worked. Failed starts always count. */
function firstAttempt(app: App, ticketId: number, state: 'failed' | 'starting'): string | null {
  return app.db.get<{ time: string | null }>(
    `SELECT MIN(attempt_at) AS time FROM pickups
     WHERE ticket_id = :ticket AND mode = 'start' AND state IN ('failed', :state)
       AND id > COALESCE((SELECT MAX(id) FROM pickups WHERE ticket_id = :ticket AND state = 'started'), 0)`,
    { ticket: ticketId, state },
  )!.time
}

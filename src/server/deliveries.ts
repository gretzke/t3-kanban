import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Delivery, DeliveryState } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { conflict, messageOf, notFound } from './errors.ts'
import { mediaOf, mediaPath } from './media.ts'
import { answerMessage, commentMessage, resumeMessage } from './messages.ts'
import { latestPickup, markFailed, markStarted, pickupById, setPickupState } from './pickups.ts'
import { showThread } from './projects.ts'
import { answerOf, questionByNumber } from './questions.ts'
import { isActive, ticketById } from './tickets.ts'

const MAX_ATTEMPTS = 5
const CLOCK_TOLERANCE_MS = 5000
const UNCERTAIN = 'The T3 Code database cannot be read, so it is not known whether the message arrived'
const NOT_ARRIVED = 'The message did not arrive in the thread'
const WAITS_FOR_INPUT = 'The thread waits for input in T3 Code'

type OwnerColumn = 'comment_id' | 'question_number' | 'pickup_id'

interface DeliveryRow {
  id: number
  kind: 'comment' | 'answer' | 'resume'
  comment_id: number | null
  question_number: number | null
  pickup_id: number | null
  thread_id: string | null
  ref: string
  state: DeliveryState
  /** Sends since the user last ordered a retry. */
  attempts: number
  /** Tries in a row that did not send the message, for the wait before the next one. */
  failures: number
  /** Time of the first send. */
  attempt_at: string | null
  next_try_at: string | null
  error: string | null
  updated_at: string
}

const OWNER_COLUMNS = { comment: 'comment_id', answer: 'question_number', resume: 'pickup_id' } as const

/** Plans a message. It runs in the transaction that makes the reason for the message. */
export function createDelivery(
  app: App,
  kind: DeliveryRow['kind'],
  ownerId: number,
  threadId: string | null,
): void {
  const time = now()
  app.db.run(
    `INSERT INTO deliveries (kind, ${OWNER_COLUMNS[kind]}, thread_id, ref, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    kind,
    ownerId,
    threadId,
    `kb-${randomBytes(6).toString('hex')}`,
    time,
    time,
  )
}

export function deliveryOf(app: App, column: OwnerColumn, ownerId: number): Delivery | null {
  const row = app.db.get<DeliveryRow>(`SELECT * FROM deliveries WHERE ${column} = ?`, ownerId)
  return row ? toDelivery(row) : null
}

function toDelivery(row: DeliveryRow): Delivery {
  return { id: row.id, state: row.state, error: row.error }
}

function deliveryById(app: App, id: number): DeliveryRow | undefined {
  return app.db.get<DeliveryRow>('SELECT * FROM deliveries WHERE id = ?', id)
}

/** Creates the message of a resume, or uses the one of a failed try again. */
export function planResume(app: App, pickupId: number, threadId: string): void {
  const earlier = app.db.get<DeliveryRow>('SELECT * FROM deliveries WHERE pickup_id = ?', pickupId)
  if (earlier) makeDue(app, earlier)
  else createDelivery(app, 'resume', pickupId, threadId)
}

/** The first send time stays, so that a late arrival of an earlier send is still found. */
function makeDue(app: App, row: DeliveryRow): void {
  app.db.run(
    `UPDATE deliveries SET state = 'pending', attempts = 0, failures = 0, next_try_at = NULL, error = NULL,
       updated_at = ?
     WHERE id = ?`,
    now(),
    row.id,
  )
}

function requestedDelivery(app: App, id: number): DeliveryRow {
  const row = deliveryById(app, id)
  if (!row) throw notFound('This message does not exist')
  return row
}

export function retryDelivery(app: App, actor: Actor, id: number): Delivery {
  requireHuman(actor)
  return app.db.tx(() => {
    const row = requestedDelivery(app, id)
    const canRetry = ['failed', 'uncertain'].includes(row.state) || (row.state === 'pending' && row.error !== null)
    if (!canRetry) throw conflict(`The message is ${row.state}, so there is nothing to try again`)
    if (row.kind === 'resume' && row.state === 'failed') queueResumeAgain(app, row)
    else makeDue(app, row)
    reportChange(app, row)
    return toDelivery(deliveryById(app, id)!)
  })
}

/** The pickup waits for a slot again. Its start makes the message due. */
function queueResumeAgain(app: App, row: DeliveryRow): void {
  const pickup = pickupById(app, row.pickup_id!)!
  const ticket = ticketById(app, pickup.ticket_id)!
  const isCurrent = latestPickup(app, ticket.id)?.id === pickup.id && ticket.thread_id === pickup.thread_id
  const isWorking = ticket.thread_state === 'running' || ticket.thread_state === 'needs_input'
  if (!isCurrent || isWorking || !isActive(ticket.status)) {
    throw conflict(`${ticket.key} changed after this message. Start the ticket instead.`)
  }
  setPickupState(app, pickup, 'queued')
}

/** The user saw the message in the thread. */
export function resolveDelivery(app: App, actor: Actor, id: number): Delivery {
  requireHuman(actor)
  return app.db.tx(() => {
    const row = requestedDelivery(app, id)
    if (row.state !== 'uncertain') throw conflict(`The message is ${row.state}. Only an uncertain one can be resolved.`)
    finish(app, row, 'sent', null)
    return toDelivery(deliveryById(app, id)!)
  })
}

function reportChange(app: App, row: DeliveryRow): void {
  if (row.question_number !== null) {
    app.db.changed('questions', `Q-${row.question_number}`)
    return
  }
  app.db.changed('tickets', ticketOf(app, row).key)
}

function ticketOf(app: App, row: DeliveryRow): { id: number; key: string } {
  return app.db.get<{ id: number; key: string }>(
    `SELECT t.id, prefix || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = project_id
     WHERE t.id = COALESCE((SELECT ticket_id FROM comments WHERE id = ?), (SELECT ticket_id FROM pickups WHERE id = ?))`,
    row.comment_id,
    row.pickup_id,
  )!
}

export interface DeliveryWorker {
  /** Sends all due messages, one at a time per thread. */
  pump(): void
  /** Finds out what happened to the sends of an earlier server process. */
  recover(): void
}

export function createDeliveryWorker(app: App): DeliveryWorker {
  const busy = new Set<string>()
  let timer: NodeJS.Timeout | undefined

  function occupy(row: DeliveryRow, work: Promise<void>): void {
    busy.add(row.thread_id!)
    work
      .catch((error) => {
        app.log('error', 'delivery.error', { id: row.id, error: messageOf(error) })
        postpone(app, row, 'Internal error. See logs/server.log.')
      })
      .finally(() => busy.delete(row.thread_id!))
      .then(pump)
  }

  function pump(): void {
    clearTimeout(timer)
    let nextTry = Infinity
    for (const row of firstOfEachThread(app)) {
      if (busy.has(row.thread_id!) || row.state === 'sending') continue
      const dueAt = row.next_try_at ? Date.parse(row.next_try_at) : 0
      if (dueAt <= Date.now()) occupy(row, deliver(app, row))
      else nextTry = Math.min(nextTry, dueAt)
    }
    if (nextTry !== Infinity) timer = setTimeout(pump, Math.max(0, nextTry - Date.now()))
  }

  return {
    pump,
    recover() {
      for (const row of app.db.all<DeliveryRow>("SELECT * FROM deliveries WHERE state = 'sending'")) {
        occupy(row, recoverSend(app, row))
      }
    },
  }
}

/** A message waits behind the open ones of its thread, but not behind a failed or uncertain one. */
function firstOfEachThread(app: App): DeliveryRow[] {
  return app.db.all<DeliveryRow>(
    `SELECT * FROM deliveries WHERE id IN (
       SELECT MIN(id) FROM deliveries
       WHERE state IN ('pending', 'sending') AND thread_id IS NOT NULL GROUP BY thread_id)`,
  )
}

async function deliver(app: App, row: DeliveryRow): Promise<void> {
  const threadId = row.thread_id!
  const shown = await showThread(app, threadId)
  if (!shown.ok) return postpone(app, row, shown.error)
  if (shown.data.pendingRequestCount > 0) {
    // `t3 thread send` would use the text as the answer to that request.
    return save(app, row, () => setPending(app, row, WAITS_FOR_INPUT, app.config.timing.inputRetryMs))
  }
  if (row.attempt_at !== null) {
    const arrived = hasArrived(app, row)
    if (arrived) return save(app, row, () => finish(app, row, 'sent', null))
    // attempts is 0 after a retry of the user, who decided that the message did not arrive.
    if (arrived === null && row.attempts > 0) return save(app, row, () => finish(app, row, 'uncertain', UNCERTAIN))
  }
  const sending = beginSend(app, row)
  if (!sending) return
  const result = await app.t3.sendMessage(threadId, messageText(app, sending))
  if (result.ok) save(app, sending, () => finish(app, sending, 'sent', null))
  else await settleSend(app, sending, result.error)
}

/** Returns null if the message was cancelled or deleted in the meantime. */
function beginSend(app: App, row: DeliveryRow): DeliveryRow | null {
  return app.db.tx(() => {
    const time = now()
    const changed = app.db.run(
      `UPDATE deliveries SET state = 'sending', attempts = attempts + 1, attempt_at = COALESCE(attempt_at, ?),
         error = NULL, updated_at = ?
       WHERE id = ? AND state = 'pending'`,
      time,
      time,
      row.id,
    )
    if (changed === 0) return null
    reportChange(app, row)
    return deliveryById(app, row.id)!
  })
}

async function recoverSend(app: App, row: DeliveryRow): Promise<void> {
  // updated_at is the time of the last send.
  await app.t3.waitForOldSend(row.thread_id!, row.updated_at)
  await settleSend(app, row, NOT_ARRIVED)
}

/** Finds out whether a send with an unclear result arrived. */
async function settleSend(app: App, row: DeliveryRow, error: string): Promise<void> {
  let arrived = hasArrived(app, row)
  if (arrived === false) {
    await sleep(app.config.timing.settleMs)
    arrived = hasArrived(app, row)
  }
  if (arrived === null) return save(app, row, () => finish(app, row, 'uncertain', UNCERTAIN))
  if (arrived) return save(app, row, () => finish(app, row, 'sent', null))
  if (row.attempts >= MAX_ATTEMPTS) return save(app, row, () => finish(app, row, 'failed', error))
  postpone(app, row, error)
}

function hasArrived(app: App, row: DeliveryRow): boolean | null {
  const since = new Date(Date.parse(row.attempt_at!) - CLOCK_TOLERANCE_MS).toISOString()
  return app.t3db.hasUserMessage(row.thread_id!, row.ref, since)
}

function postpone(app: App, row: DeliveryRow, error: string): void {
  const { retry1Ms, retry2Ms, retry3Ms } = app.config.timing
  const wait = [retry1Ms, retry2Ms][row.failures] ?? retry3Ms
  save(app, row, () => {
    setPending(app, row, error, wait)
    app.db.run('UPDATE deliveries SET failures = failures + 1 WHERE id = ?', row.id)
  })
}

/** Saves the result, unless the row was cancelled, deleted or ordered again in the meantime. */
function save(app: App, row: DeliveryRow, write: () => void): void {
  app.db.tx(() => {
    const current = deliveryById(app, row.id)
    if (current && current.state === row.state) write()
  })
}

function setPending(app: App, row: DeliveryRow, error: string, wait: number): void {
  app.db.run(
    "UPDATE deliveries SET state = 'pending', error = ?, next_try_at = ?, updated_at = ? WHERE id = ?",
    error,
    new Date(Date.now() + wait).toISOString(),
    now(),
    row.id,
  )
  reportChange(app, row)
  app.log('info', 'delivery.pending', { id: row.id, kind: row.kind, error })
}

/** The state of a resume message and of its pickup change in one transaction. */
function finish(app: App, row: DeliveryRow, state: 'sent' | 'failed' | 'uncertain', error: string | null): void {
  app.db.run('UPDATE deliveries SET state = ?, error = ?, updated_at = ? WHERE id = ?', state, error, now(), row.id)
  const pickup = row.pickup_id === null ? undefined : pickupById(app, row.pickup_id)
  if (pickup?.state === 'starting') {
    if (state === 'sent') markStarted(app, pickup, row.thread_id!)
    if (state === 'failed') markFailed(app, pickup, error ?? NOT_ARRIVED)
  }
  reportChange(app, row)
  app.log(state === 'sent' ? 'info' : 'warn', `delivery.${state}`, {
    id: row.id,
    kind: row.kind,
    ...(error === null ? {} : { error }),
  })
}

function messageText(app: App, row: DeliveryRow): string {
  if (row.question_number !== null) {
    const question = questionByNumber(app, row.question_number)
    const answer = answerOf(question)!
    return answerMessage(
      app.command,
      `Q-${question.number}`,
      question.question,
      { text: answer.text, ownWords: answer.option === null },
      row.ref,
    )
  }
  const { key } = ticketOf(app, row)
  if (row.comment_id === null) return resumeMessage(app.command, key, row.ref)
  const { body } = app.db.get<{ body: string }>('SELECT body FROM comments WHERE id = ?', row.comment_id)!
  const paths = mediaOf(app, 'comment_id', row.comment_id).map((item) => mediaPath(app, item))
  return commentMessage(app.command, key, body, paths, row.ref)
}

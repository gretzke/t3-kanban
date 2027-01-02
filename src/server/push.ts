import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { request, type RequestOptions } from 'node:https'
import { join } from 'node:path'
import { dayOf } from '../shared/time.ts'
import type { NotificationKind, PushDevice, PushState, SubscribeBody } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { subProjectOfItem } from './areas.ts'
import { now } from './db.ts'
import { AppError, badRequest, conflict, messageOf, notFound } from './errors.ts'
import { boardCounts, endStandingLimits, unreadIds } from './notifications.ts'
import type { IsAtComputer } from './presence.ts'
import { projectLabel } from './projects.ts'
import { createVapid, encrypt, newKeyPair, publicKeyOf, type KeyPair } from './push-crypto.ts'
import { isPushEndpoint, isReceiver } from './push-endpoint.ts'

const PUSH_SERVICE = 'https://fcm.googleapis.com/'
const MAX_SUBSCRIPTIONS = 20
const MAX_PARALLEL = 4
const MAX_ANSWER_BYTES = 2048
const REQUEST_TIMEOUT_MS = 15_000
/** An older notification is no longer news, also for the push service. */
const MAX_AGE_MS = 24 * 3_600_000
const RETRY_MS = [10_000, 60_000, 300_000, 1_800_000]
const MAX_RETRY_AFTER_MS = 3_600_000
const KEPT_JOBS_MS = 7 * 24 * 3_600_000

const HELD = `j.is_direct = 0 AND j.attempts = 0 AND j.created_at > :since AND s.origin NOT GLOB 'http:*'
  AND j.notification_id > :released`

interface SubscriptionRow {
  id: number
  endpoint: string
  p256dh: string
  auth: string
  origin: string
  label: string
  created_at: string
  last_success_at: string | null
  last_error: string | null
}

interface JobRow {
  id: number
  subscription_id: number
  notification_id: number
  is_direct: number
  created_at: string
  attempts: number
}

interface PushText {
  title: string
  body: string
  path: string
  tag: string
}

export interface PushAnswer {
  status: number
  /** The error word of Apple. The rest of the answer is dropped. */
  reason: string | null
  retryAfter: string | null
}

export type PushRequest = (endpoint: string, headers: Record<string, string>, body: Buffer) => Promise<PushAnswer>

type Outcome =
  | { state: 'sent' | 'gone'; error: null }
  | { state: 'failed'; error: string }
  | { state: 'retry'; error: string; retryAfterMs: number }

/** The only request to a push service. The tests pass another address and certificate. */
export function requestPush(
  endpoint: string,
  headers: Record<string, string>,
  body: Buffer,
  options: RequestOptions = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<PushAnswer> {
  return new Promise((resolve, reject) => {
    let answer: (() => void) | undefined
    const signal = AbortSignal.timeout(timeoutMs)
    const call = request(
      endpoint,
      { ...options, method: 'POST', agent: false, signal, headers: { ...headers, 'Content-Length': body.length } },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        answer = () => resolve(readAnswer(response, Buffer.concat(chunks)))
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk.subarray(0, MAX_ANSWER_BYTES - size))
          size += chunk.length
          if (size >= MAX_ANSWER_BYTES) response.destroy()
        })
        response.on('error', () => {})
        response.on('close', answer)
      },
    )
    // The status counts, also if the rest of the answer does not come.
    call.on('error', (error) => (answer ? answer() : reject(error)))
    call.end(body)
  })
}

function readAnswer(response: IncomingMessage, body: Buffer): PushAnswer {
  let reason: unknown
  try {
    reason = JSON.parse(body.toString('utf8'))?.reason
  } catch {
    // Most push services answer with a text or nothing.
  }
  return {
    status: response.statusCode!,
    reason: typeof reason === 'string' && /^[A-Za-z]{1,40}$/.test(reason) ? reason : null,
    retryAfter: response.headers['retry-after'] ?? null,
  }
}

export type Push = ReturnType<typeof createPush>

export function createPush(app: App, send: PushRequest, isAtComputer: IsAtComputer) {
  const keys = loadKeys(app)
  const authorization = keys && createVapid(keys)
  /** Jobs whose request runs now, so that a second start does not take them again. */
  const onTheWay = new Set<number>()

  // Removing the last device deletes all its jobs, so the next job id can be 1 again.
  // A reading covers notification ids instead.
  let readUpTo = 0
  let releasedUpTo = 0
  let isReading = false

  function pump(): void {
    if (!keys) return
    // After a sleep the push worker can run before the standing tasks.
    endStandingLimits(app, dayOf(new Date()))
    const since = new Date(Date.now() - app.config.pushHoldMinutes * 60_000).toISOString()
    startJobs(since)
    readSignal(since)
  }

  function startJobs(since: string): void {
    while (onTheWay.size < MAX_PARALLEL) {
      const job = app.db
        .all<JobRow>(
          `SELECT j.* FROM push_jobs j JOIN push_subscriptions s ON s.id = j.subscription_id
           WHERE j.state = 'pending' AND j.next_try_at <= :time AND NOT (${HELD})
           ORDER BY j.id LIMIT :count`,
          { time: now(), count: MAX_PARALLEL, since, released: releasedUpTo },
        )
        .find(({ id }) => !onTheWay.has(id))
      if (!job) return
      onTheWay.add(job.id)
      run(job)
        .finally(() => onTheWay.delete(job.id))
        .then(pump, (error: unknown) => app.log('error', 'push.job', { id: job.id, error: messageOf(error) }))
    }
  }

  function readSignal(since: string): void {
    if (isReading) return
    const { newest } = app.db.get<{ newest: number | null }>(
      `SELECT MAX(j.notification_id) AS newest FROM push_jobs j
       JOIN push_subscriptions s ON s.id = j.subscription_id
       JOIN notifications n ON n.id = j.notification_id
       WHERE j.state = 'pending' AND n.read_at IS NULL AND n.deleted_at IS NULL AND ${HELD}`,
      { since, released: releasedUpTo },
    )!
    if (newest === null || newest <= readUpTo) return
    isReading = true
    isAtComputer().then(
      (present) => {
        isReading = false
        readUpTo = newest
        if (!present) releasedUpTo = newest
        pump()
      },
      (error: unknown) => {
        isReading = false
        app.log('error', 'push.hold', { error: messageOf(error) })
      },
    )
  }

  async function run(job: JobRow): Promise<void> {
    let subscription: SubscriptionRow | undefined
    let outcome: Outcome
    try {
      subscription = subscriptionById(app, job.subscription_id)
      const text = textOf(app, job)
      if (!subscription || !text) return saveJob(app, job, { state: 'skipped' })
      outcome = await deliver(subscription, text)
    } catch (error) {
      app.log('error', 'push.job', { id: job.id, error: messageOf(error) })
      outcome = { state: 'failed', error: 'Internal error' }
    }
    app.db.tx(() => {
      if (subscription) saveOutcome(app, subscription, outcome)
      if (outcome.state === 'gone') return
      const waitMs = outcome.state === 'retry' ? RETRY_MS[job.attempts] : undefined
      if (outcome.state !== 'retry') saveJob(app, job, { state: outcome.state })
      else if (waitMs === undefined) saveJob(app, job, { state: 'failed' })
      else saveJob(app, job, { state: 'pending', waitMs: Math.max(waitMs, outcome.retryAfterMs) })
    })
  }

  async function deliver(subscription: SubscriptionRow, text: PushText): Promise<Outcome> {
    const payload = JSON.stringify({
      web_push: 8030,
      // Safari 18.4 to 26 reads it only in `notification` (webkit.org/b/297389), the standard only here.
      mutable: true,
      notification: {
        title: text.title,
        body: text.body,
        navigate: subscription.origin + text.path,
        tag: text.tag,
        mutable: true,
        data: unreadIds(app),
      },
      app_badge: String(boardCounts(app).unreadNotifications),
    })
    const body = encrypt(payload, subscription)
    if (!isPushEndpoint(subscription.endpoint)) return { state: 'failed', error: 'This push service is not allowed' }
    const headers = {
      TTL: String(MAX_AGE_MS / 1000),
      Urgency: 'high',
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      Authorization: authorization!(new URL(subscription.endpoint).origin),
    }
    let answer: PushAnswer
    try {
      answer = await send(subscription.endpoint, headers, body)
    } catch {
      return { state: 'retry', error: 'No answer from the push service', retryAfterMs: 0 }
    }
    return outcomeOf(answer)
  }

  return {
    pump,

    /** Runs at the start and at an interval, because a wait can end or a retry be due without a change of the board. */
    tick(): void {
      const limit = new Date(Date.now() - KEPT_JOBS_MS).toISOString()
      app.db.run("DELETE FROM push_jobs WHERE created_at < ?", limit)
      readUpTo = releasedUpTo
      pump()
    },

    /** A browser that gives no answer can have no connection or no push service. This tells them apart. */
    async isReachable(): Promise<boolean> {
      try {
        await send(PUSH_SERVICE, {}, Buffer.alloc(0))
        return true
      } catch {
        return false
      }
    },

    state(): PushState {
      const rows = app.db.all<SubscriptionRow>('SELECT * FROM push_subscriptions ORDER BY id')
      return { available: keys !== null, publicKey: keys?.publicKey ?? null, subscriptions: rows.map(toDevice) }
    },

    /** The same endpoint updates its row. */
    subscribe(actor: Actor, origin: string, { endpoint, keys: receiver, label }: SubscribeBody): PushDevice {
      requireHuman(actor)
      requireKeys(keys)
      if (!isPushEndpoint(endpoint)) throw badRequest('This push service is not allowed')
      if (!isReceiver(receiver)) throw badRequest('The keys of the subscription are not valid')
      return app.db.tx(() => {
        const known = app.db.get('SELECT id FROM push_subscriptions WHERE endpoint = ?', endpoint)
        const { count } = app.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM push_subscriptions')!
        if (!known && count >= MAX_SUBSCRIPTIONS) {
          throw conflict(`Push is on for ${MAX_SUBSCRIPTIONS} devices`, 'Delete a device first.')
        }
        app.db.run(
          `INSERT INTO push_subscriptions (endpoint, p256dh, auth, origin, label, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
             origin = excluded.origin, label = excluded.label, last_error = NULL`,
          endpoint,
          receiver.p256dh,
          receiver.auth,
          origin,
          label,
          now(),
        )
        app.db.changed('notifications')
        return toDevice(
          app.db.get<SubscriptionRow>('SELECT * FROM push_subscriptions WHERE endpoint = ?', endpoint)!,
        )
      })
    },

    unsubscribe(actor: Actor, endpointHash: string): void {
      requireHuman(actor)
      app.db.tx(() => {
        app.db.run('DELETE FROM push_subscriptions WHERE id = ?', subscriptionByHash(app, endpointHash).id)
        app.db.changed('notifications')
      })
    },
  }
}

function requireKeys(keys: KeyPair | null): void {
  if (!keys) throw new AppError('unavailable', 'The push key cannot be used. See logs/server.log.')
}

/** Null means that push is off. */
function loadKeys(app: App): KeyPair | null {
  const file = join(app.home, 'push-key.json')
  try {
    if (!existsSync(file)) {
      // The subscriptions belong to the old key. They go first, so that a crash in between leaves none of them.
      app.db.run('DELETE FROM push_subscriptions')
      writeFileSync(file, `${JSON.stringify(newKeyPair())}\n`, { flag: 'wx', mode: 0o600 })
    }
    return readKeys(file)
  } catch (error) {
    // The error of the JSON parser has a part of the content, so it stays out of the log.
    app.log('error', 'push.key', { file, code: (error as NodeJS.ErrnoException).code ?? 'invalid' })
    return null
  }
}

function readKeys(file: string): KeyPair {
  const { publicKey, privateKey } = JSON.parse(readFileSync(file, 'utf8')) as KeyPair
  if (Buffer.from(privateKey, 'base64url').length !== 32 || publicKeyOf(privateKey) !== publicKey) {
    throw new Error('The keys do not match')
  }
  return { publicKey, privateKey }
}

function subscriptionById(app: App, id: number): SubscriptionRow | undefined {
  return app.db.get<SubscriptionRow>('SELECT * FROM push_subscriptions WHERE id = ?', id)
}

/** A device is known by its hash, because the id of a deleted row can belong to a new device. */
function subscriptionByHash(app: App, endpointHash: string): SubscriptionRow {
  const rows = app.db.all<SubscriptionRow>('SELECT * FROM push_subscriptions')
  const row = rows.find(({ endpoint }) => hashOf(endpoint) === endpointHash)
  if (!row) throw notFound('This device does not exist')
  return row
}

function hashOf(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex')
}

function toDevice(row: SubscriptionRow): PushDevice {
  return {
    label: row.label,
    endpointHash: hashOf(row.endpoint),
    createdAt: row.created_at,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
  }
}

function outcomeOf({ status, reason, retryAfter }: PushAnswer): Outcome {
  if (status >= 200 && status <= 202) return { state: 'sent', error: null }
  if (status === 404 || status === 410) return { state: 'gone', error: null }
  const error = reason ? `${status} ${reason}` : String(status)
  if (status !== 429 && status < 500) return { state: 'failed', error }
  return { state: 'retry', error, retryAfterMs: retryAfterMs(retryAfter) }
}

/** The header has seconds or a date. */
function retryAfterMs(value: string | null): number {
  if (value === null) return 0
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isNaN(ms) ? 0 : Math.min(ms, MAX_RETRY_AFTER_MS)
}

/** An id can belong to a new device after a delete, so the endpoint must match too. */
function saveOutcome(app: App, { id, endpoint }: SubscriptionRow, { state, error }: Outcome): void {
  if (state === 'sent') {
    app.db.run('UPDATE push_subscriptions SET last_success_at = ? WHERE id = ? AND endpoint = ?', now(), id, endpoint)
  } else {
    app.log('warn', `push.${state}`, { subscription: id, error })
  }
  const changed =
    state === 'gone'
      ? app.db.run('DELETE FROM push_subscriptions WHERE id = ? AND endpoint = ?', id, endpoint)
      : app.db.run(
          'UPDATE push_subscriptions SET last_error = :error WHERE id = :id AND endpoint = :endpoint AND last_error IS NOT :error',
          { error, id, endpoint },
        )
  if (changed > 0) app.db.changed('notifications')
}

/** An id can belong to a new job after a delete, so the notification must match too. */
function saveJob(
  app: App,
  job: JobRow,
  next: { state: 'sent' | 'failed' | 'skipped' } | { state: 'pending'; waitMs: number },
): void {
  app.db.run(
    'UPDATE push_jobs SET state = ?, attempts = ?, next_try_at = ? WHERE id = ? AND notification_id = ?',
    next.state,
    next.state === 'skipped' ? job.attempts : job.attempts + 1,
    'waitMs' in next ? new Date(Date.now() + next.waitMs).toISOString() : null,
    job.id,
    job.notification_id,
  )
}

/**
 * The lock screen shows this text, so it has no context, no answer and no error.
 * Null means that the notification is read, gone or too old.
 */
function textOf(app: App, job: JobRow): PushText | null {
  const notificationId = job.notification_id
  const row = app.db.get<{
    kind: NotificationKind
    project_id: string
    is_start: number
    standing_id: number | null
    title: string
    body: string
    question_number: number | null
    question: string | null
    question_ticket_id: number | null
    thread_id: string | null
    ticket_key: string | null
    ticket_title: string | null
  }>(
    `SELECT n.kind, n.project_id, n.dedupe_key GLOB 'start:*' AS is_start, n.standing_id, n.title,
       n.body, n.question_number, q.question, q.ticket_id AS question_ticket_id, q.thread_id,
       p.prefix || '-' || t.number AS ticket_key, t.title AS ticket_title
     FROM notifications n
     LEFT JOIN questions q ON q.number = n.question_number
     LEFT JOIN standing_tasks st ON st.id = COALESCE(q.standing_id, n.standing_id)
     LEFT JOIN tickets t ON t.id = n.ticket_id
     LEFT JOIN projects p ON p.id = t.project_id
     WHERE n.id = ? AND n.read_at IS NULL AND n.deleted_at IS NULL AND COALESCE(?, n.created_at) > ?
       -- After the end nobody can answer a question or start a paused task.
       -- An active task can still wait for its last worker, and a failure can be reported after the end.
       AND (st.ends_at <= ? AND (q.number IS NOT NULL OR st.state = 'paused')) IS NOT TRUE`,
    notificationId,
    job.is_direct ? job.created_at : null,
    new Date(Date.now() - MAX_AGE_MS).toISOString(),
    now(),
  )
  if (!row) return null
  if (row.standing_id !== null) {
    return { title: shorten(row.title, 80), body: row.body, path: `/s/S-${row.standing_id}`, tag: `n${notificationId}` }
  }
  const isQuestion = row.question_number !== null
  const key = isQuestion ? `Q-${row.question_number}` : row.ticket_key!
  const title = {
    question: `${key} ${placeOf(app, row.project_id, row.question_ticket_id, row.thread_id)}`,
    review: `${key} ready for review`,
    delivery_failed: `${key} not ${row.is_start ? 'started' : 'delivered'}`,
  }[row.kind]
  return {
    title,
    body: isQuestion ? shorten(row.question!, 120) : shorten(row.ticket_title!, 80),
    path: `/${isQuestion ? 'q' : 't'}/${key}`,
    tag: `n${notificationId}`,
  }
}

/** Both names are cut on their own, so that the sub-project stays visible behind a long project. */
function placeOf(app: App, projectId: string, ticketId: number | null, threadId: string | null): string {
  const project = projectLabel(app, projectId)
  const subProject = subProjectOfItem(app, { projectId, ticketId, threadId })
  return subProject ? `${shorten(project, 20)} / ${shorten(subProject.name, 30)}` : shorten(project, 40)
}

function shorten(text: string, max: number): string {
  const characters = [...text]
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('').trimEnd()}…`
}

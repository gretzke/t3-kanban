import { LIMITS, type Counts, type Notification, type NotificationKind } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { subProjectOfItem } from './areas.ts'
import { now } from './db.ts'
import { notFound } from './errors.ts'
import type { TicketRow } from './tickets.ts'

interface NotificationRow {
  id: number
  kind: NotificationKind
  project_id: string
  ticket_key: string | null
  question_number: number | null
  standing_id: number | null
  title: string
  body: string
  created_at: string
  read_at: string | null
}

/** Creates a notification once per dedupe key. The push jobs can come later. It runs in the transaction of the caller. */
function notify(
  app: App,
  notification: {
    kind: NotificationKind
    dedupeKey: string
    projectId: string
    ticketId?: number
    questionNumber?: number
    standingId?: number
    title: string
    body: string
  },
  push: 'held' | 'none' = 'held',
): void {
  const added = app.db.run(
    `INSERT OR IGNORE INTO notifications
       (kind, dedupe_key, project_id, ticket_id, question_number, standing_id, title, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    notification.kind,
    notification.dedupeKey,
    notification.projectId,
    notification.ticketId ?? null,
    notification.questionNumber ?? null,
    notification.standingId ?? null,
    notification.title,
    notification.body,
    now(),
  )
  if (added > 0 && push === 'held') {
    app.db.run(
      `INSERT INTO push_jobs (subscription_id, notification_id, state, next_try_at, created_at)
       SELECT s.id, n.id, 'pending', n.created_at, n.created_at
       FROM push_subscriptions s JOIN notifications n ON n.dedupe_key = ?`,
      notification.dedupeKey,
    )
  }
  app.db.changed('notifications')
}

/** Hides the notifications whose reason is over. The key stays, so it still stops a second one for the same event. */
function end(app: App, keys: string): void {
  const changed = app.db.run(
    'UPDATE notifications SET deleted_at = ? WHERE dedupe_key GLOB ? AND deleted_at IS NULL',
    now(),
    keys,
  )
  if (changed > 0) app.db.changed('notifications')
}

/** Hides them too, but the same event can cause a new one. */
function endAndRelease(app: App, keys: string): void {
  const changed = app.db.run(
    "UPDATE notifications SET deleted_at = COALESCE(deleted_at, ?), dedupe_key = 'ended:' || id WHERE dedupe_key GLOB ?",
    now(),
    keys,
  )
  if (changed > 0) app.db.changed('notifications')
}

/** A restored ticket keeps the time of its status, so its old notification must release the key first. */
export function notifyReview(app: App, ticket: TicketRow): void {
  endAndRelease(app, `review:${ticket.id}:*`)
  notify(app, {
    kind: 'review',
    dedupeKey: `review:${ticket.id}:${ticket.status_changed_at}`,
    projectId: ticket.project_id,
    ticketId: ticket.id,
    title: `${ticket.key} ${ticket.title}`,
    body: 'Ready for review',
  })
}

/** The ticket left Review or is archived. */
export function endReviewNotification(app: App, ticketId: number): void {
  end(app, `review:${ticketId}:*`)
}

export function notifyNotDelivered(
  app: App,
  message: {
    messageId: number
    retries: number
    projectId: string
    ticketId?: number
    questionNumber?: number
    title: string
    error: string
  },
): void {
  const { messageId, retries, error, ...about } = message
  notify(app, {
    ...about,
    kind: 'delivery_failed',
    dedupeKey: `delivery:${messageId}:${retries}`,
    body: `Not delivered: ${error}`,
  })
}

/** The message arrived after all, or nothing is left to send. */
export function endDeliveryNotifications(app: App, messageId: number): void {
  end(app, `delivery:${messageId}:*`)
}

/** Only archived tickets are left in the message. After a restore the same message can cause a new notification. */
export function releaseDeliveryNotifications(app: App, messageId: number): void {
  endAndRelease(app, `delivery:${messageId}:*`)
}

/** A ticket with a start time that nobody took in time. */
export function notifyNotStarted(
  app: App,
  start: { id: number; project_id: string; key: string; title: string; due_at: string },
): void {
  const time = new Date(start.due_at).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  notify(app, {
    kind: 'delivery_failed',
    dedupeKey: `start:${start.id}:${start.due_at}`,
    projectId: start.project_id,
    ticketId: start.id,
    title: `${start.key} ${start.title}`,
    body: `Not started since ${time}`,
  })
}

/** Somebody took the ticket. */
export function endStartNotification(app: App, ticketId: number): void {
  end(app, `start:${ticketId}:*`)
}

/** A notification about a ticket that is no longer news in the message changes to the given ticket. */
export function moveDeliveryNotifications(
  app: App,
  messageId: number,
  ticket: { ticket_id: number; key: string; title: string },
  news: { ticket_id: number }[],
): void {
  const changed = app.db.run(
    `UPDATE notifications SET ticket_id = :ticket, title = :title
     WHERE dedupe_key GLOB :keys
       AND ticket_id NOT IN (SELECT value FROM json_each(:news))`,
    {
      ticket: ticket.ticket_id,
      title: `${ticket.key} ${ticket.title}`,
      keys: `delivery:${messageId}:*`,
      news: JSON.stringify(news.map(({ ticket_id: id }) => id)),
    },
  )
  if (changed > 0) app.db.changed('notifications')
}

export function notifyQuestion(
  app: App,
  question: { number: number; projectId: string; text: string },
  projectLabel: string,
  push: 'held' | 'none' = 'held',
): void {
  notify(app, {
    kind: 'question',
    dedupeKey: `question:${question.number}`,
    projectId: question.projectId,
    questionNumber: question.number,
    title: `Q-${question.number} ${question.text}`,
    body: projectLabel,
  }, push)
}

/** Ask the user now, unless the notification is already read or gone. */
export function pushNow(app: App, dedupeKey: string): void {
  app.db.run(
    `INSERT OR IGNORE INTO push_jobs (subscription_id, notification_id, state, next_try_at, created_at, is_direct)
     SELECT s.id, n.id, 'pending', :time, :time, 1
     FROM push_subscriptions s JOIN notifications n ON n.dedupe_key = :key
     WHERE n.read_at IS NULL AND n.deleted_at IS NULL`,
    { key: dedupeKey, time: now() },
  )
  app.db.changed('notifications')
}

export function endQuestionNotification(app: App, number: number): void {
  end(app, `question:${number}`)
}

interface StandingRef {
  id: number
  project_id: string
  name: string
}

const aboutStanding = ({ id, project_id: projectId, name }: StandingRef) => ({
  projectId,
  standingId: id,
  title: `S-${id} ${name}`,
})

/** A version of an agent waits for the user. One unread notification is enough, however often the agent changes it. */
export function notifyStandingApproval(app: App, task: StandingRef, version: number, isDraft: boolean): void {
  const isTold = app.db.get(
    "SELECT 1 FROM notifications WHERE standing_id = ? AND kind = 'review' AND read_at IS NULL AND deleted_at IS NULL",
    task.id,
  )
  if (isTold) return
  notify(app, {
    ...aboutStanding(task),
    kind: 'review',
    dedupeKey: `standing-approval:${task.id}:${version}`,
    body: isDraft ? 'Ready to start' : 'Changed',
  })
}

export function notifyStandingFailed(
  app: App,
  task: StandingRef,
  runId: number,
  failures: number,
  what: 'Paused' | 'Ended',
): void {
  notify(app, {
    ...aboutStanding(task),
    kind: 'delivery_failed',
    dedupeKey: `standing-failed:${runId}`,
    body: `${what} after ${failures} failed runs`,
  })
}

/** The runner asks for it at each look, so a known one must not count as a change. */
export function notifyStandingLimit(app: App, task: StandingRef, starts: number, date: string): void {
  const dedupeKey = `standing-limit:${task.id}:${date}`
  if (app.db.get('SELECT 1 FROM notifications WHERE dedupe_key = ?', dedupeKey)) return
  notify(app, {
    ...aboutStanding(task),
    kind: 'delivery_failed',
    dedupeKey,
    body: `${starts} start${starts === 1 ? '' : 's'} today, the limit of the task`,
  })
}

/** The user started the task, or it ended. The keys stay, so the limit is not told again on the same day. */
export function endStandingNotifications(app: App, id: number): void {
  const changed = app.db.run(
    'UPDATE notifications SET deleted_at = ? WHERE standing_id = ? AND deleted_at IS NULL',
    now(),
    id,
  )
  if (changed > 0) app.db.changed('notifications')
}

/** A limit counts only for its day. The runner calls this at each look, so it reads first. */
export function endStandingLimits(app: App, today: string): void {
  const isOver = "dedupe_key GLOB 'standing-limit:*' AND substr(dedupe_key, -10) < ? AND deleted_at IS NULL"
  if (!app.db.get(`SELECT 1 FROM notifications WHERE ${isOver}`, today)) return
  app.db.tx(() => {
    app.db.run(`UPDATE notifications SET deleted_at = ? WHERE ${isOver}`, now(), today)
    app.db.changed('notifications')
  })
}

export function listNotifications(app: App): Notification[] {
  const rows = app.db.all<NotificationRow & { about_ticket_id: number | null; thread_id: string | null }>(
    `SELECT n.*, t.id AS about_ticket_id, q.thread_id, prefix || '-' || t.number AS ticket_key
     FROM notifications n
     LEFT JOIN questions q ON q.number = n.question_number
     LEFT JOIN tickets t ON t.id = COALESCE(n.ticket_id, q.ticket_id)
     LEFT JOIN projects p ON p.id = t.project_id
     WHERE n.deleted_at IS NULL
     ORDER BY n.id DESC LIMIT ?`,
    LIMITS.notifications,
  )
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    projectId: row.project_id,
    subProject: subProjectOfItem(app, { projectId: row.project_id, ticketId: row.about_ticket_id, threadId: row.thread_id }),
    ticketKey: row.ticket_key,
    questionKey: row.question_number === null ? null : `Q-${row.question_number}`,
    standingKey: row.standing_id === null ? null : `S-${row.standing_id}`,
    title: row.title,
    body: row.body,
    createdAt: row.created_at,
    readAt: row.read_at,
  }))
}

export function boardCounts(app: App): Counts {
  return app.db.get<Counts>(
    `SELECT
       (SELECT COUNT(*) FROM questions WHERE status = 'open') AS openQuestions,
       (SELECT COUNT(*) FROM notifications WHERE read_at IS NULL AND deleted_at IS NULL) AS unreadNotifications`,
  )!
}

/** More ids can make a push too large. */
const MAX_UNREAD_IDS = 100

/** A notification never becomes unread again, so an id from `from` to `to` that is not in `unread` is over for good. */
export function unreadIds(app: App): { unread: number[]; from: number; to: number } {
  const unread = app.db
    .all<{ id: number }>(
      'SELECT id FROM notifications WHERE read_at IS NULL AND deleted_at IS NULL ORDER BY id DESC LIMIT ?',
      MAX_UNREAD_IDS,
    )
    .map(({ id }) => id)
  const from = unread.length < MAX_UNREAD_IDS ? 0 : unread.at(-1)!
  const { newest } = app.db.get<{ newest: number | null }>('SELECT MAX(id) AS newest FROM notifications')!
  return { unread, from, to: newest ?? 0 }
}

export function readNotifications(app: App, actor: Actor, ids: number[] | 'all'): Counts {
  requireHuman(actor)
  return app.db.tx(() => {
    if (ids === 'all') app.db.run('UPDATE notifications SET read_at = ? WHERE read_at IS NULL', now())
    else {
      for (const id of ids) {
        app.db.run('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL', now(), id)
      }
    }
    app.db.changed('notifications')
    return boardCounts(app)
  })
}

/**
 * A deleted row stays hidden, so that its dedupe key still stops a second notification for the same event.
 * The reason can end just before the tap of the user, so a hidden one is no error.
 */
export function deleteNotification(app: App, actor: Actor, id: number): Counts {
  requireHuman(actor)
  return app.db.tx(() => {
    if (!app.db.get('SELECT 1 FROM notifications WHERE id = ?', id)) throw notFound('This notification does not exist')
    const changed = app.db.run('UPDATE notifications SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', now(), id)
    if (changed > 0) app.db.changed('notifications')
    return boardCounts(app)
  })
}

export function deleteAllNotifications(app: App, actor: Actor): Counts {
  requireHuman(actor)
  return app.db.tx(() => {
    app.db.run('UPDATE notifications SET deleted_at = ? WHERE deleted_at IS NULL', now())
    app.db.changed('notifications')
    return boardCounts(app)
  })
}

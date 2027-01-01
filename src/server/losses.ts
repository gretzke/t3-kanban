import type { DeliveryState } from '../shared/types.ts'
import type { App } from './app.ts'
import { areaOf, areaOfDispatcher, isDispatcherNow, type AreaId } from './areas.ts'
import type { Timing } from './config.ts'
import { now } from './db.ts'
import type { Stall } from './stalls.ts'
import { ACTIVE_STATUSES, WAITS_FOR_START } from './t3-agents.ts'
import type { LastTurn } from './t3-db.ts'

/**
 * The dispatchers, and the only definition of a dispatcher that is lost. The board keeps the messages of a lost
 * dispatcher until it works again or another thread takes over.
 */

export type LossReason = 'gone' | 'failed' | 'stalled' | 'handed_over'

export interface Loss {
  /**
   * Archived or deleted, or its last turn failed and nothing started, or it shows no activity, or it handed over and
   * the next one is not registered yet.
   */
  reason: LossReason
  since: string
  runId: string | null
}

/** A thread that is or was the dispatcher of an area. */
export interface DispatcherRow {
  thread_id: string
  project_id: string
  buffers_json: string
  lost_reason: LossReason | null
  lost_since: string | null
  lost_run_id: string | null
  /** The message to the orchestrator chat that the user ordered for this loss. */
  alert_id: number | null
  /** The last message with which the board started it. */
  wake_id: number | null
  /** Wakes after a failed turn since its last completed turn. The board itself makes MAX_WAKES, one more is of the user. */
  wakes: number
}

export const MAX_WAKES = 2

/** The threads below the orchestrator chat that are no owners. */
export interface DispatcherTree {
  dispatcher: string | null
  /** The threads between the chat and a dispatcher, also an earlier one. They only wait. */
  buffers: Set<string>
  /** The buffers and all dispatchers. An agent that one of them started counts as one of the chat. */
  members: Set<string>
}

/** Undefined if the thread is not the dispatcher of an area now. */
export function currentDispatcher(app: App, threadId: string): DispatcherRow | undefined {
  return app.db.get<DispatcherRow>(
    `SELECT * FROM dispatchers WHERE thread_id = ? AND ${isDispatcherNow('dispatchers.thread_id')}`,
    threadId,
  )
}

/** No note can start this dispatcher again, so the board keeps all messages for the next one. */
export function keepsAll(reason: LossReason | null): boolean {
  return reason === 'gone' || reason === 'handed_over'
}

/**
 * The message is on its way, or it went out a moment ago, so its turn can still begin. The only definition for a wake and
 * for the message to the chat.
 */
export function isStarting(app: App, messageId: number | null, time: number): boolean {
  if (messageId === null) return false
  const message = app.db.get<{ state: DeliveryState; attempt_at: string | null }>(
    'SELECT state, attempt_at FROM messages WHERE id = ?',
    messageId,
  )
  if (message?.state === 'pending' || message?.state === 'sending') return true
  return message?.state === 'sent' && time - Date.parse(message.attempt_at!) < app.config.timing.dispatcherLostMs
}

/** While the board itself still tries to start the dispatcher, its loss is no problem of the user. */
export function isShown(app: App, { lost_reason: reason, wakes, wake_id: wakeId }: DispatcherRow, time: number): boolean {
  if (reason === 'gone' || reason === 'stalled') return true
  if (reason !== 'failed') return false
  return wakes > MAX_WAKES || (wakes === MAX_WAKES && !isStarting(app, wakeId, time))
}

/** The user ordered a start of the lost dispatcher, and it can still work. */
export function isRepairing(app: App, row: DispatcherRow, time: number): boolean {
  // A wake cannot start one that was archived since then.
  const isWoken = row.lost_reason === 'failed' && row.wakes > MAX_WAKES && isStarting(app, row.wake_id, time)
  return isStarting(app, row.alert_id, time) || isWoken
}

/** The time in which somebody else can start the dispatcher, or the next one can register. It does not pass in a sleep. */
export function isQuiet(app: App, { lost_since: since }: DispatcherRow, time: number): boolean {
  return time - Math.max(Date.parse(since!), app.agentWatch.awakeSince) >= app.config.timing.dispatcherLostMs
}

/** Also for one that was replaced since then. */
export function hasHandedOver(app: App, area: AreaId, threadId: string): boolean {
  const row = app.db.get(
    `SELECT 1 FROM dispatchers
     WHERE thread_id = ? AND project_id = ? AND sub_project_id IS ? AND lost_reason = 'handed_over'`,
    threadId,
    area.projectId,
    area.subProjectId,
  )
  return row !== undefined
}

/** Also for an earlier one. */
export function isDispatcher(app: App, threadId: string): boolean {
  return app.db.get('SELECT 1 FROM dispatchers WHERE thread_id = ?', threadId) !== undefined
}

/**
 * In the transaction of the caller. A thread that registers again has no loss any more. The present dispatcher of the
 * area keeps its row: after a renewal it reads its old task and registers again, and this must not change its wakes.
 */
export function insertDispatcher(app: App, area: AreaId, threadId: string, buffers: string[]): void {
  if (areaOf(app, area.projectId, area.subProjectId).dispatcher === threadId) {
    app.db.run(
      `UPDATE dispatchers SET buffers_json = ?, lost_reason = NULL, lost_since = NULL, lost_run_id = NULL, alert_id = NULL
       WHERE thread_id = ?`,
      JSON.stringify(buffers),
      threadId,
    )
    return
  }
  app.db.run(
    `INSERT INTO dispatchers (thread_id, project_id, sub_project_id, buffers_json, registered_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET project_id = excluded.project_id, sub_project_id = excluded.sub_project_id,
       buffers_json = excluded.buffers_json, registered_at = excluded.registered_at, lost_reason = NULL,
       lost_since = NULL, lost_run_id = NULL, alert_id = NULL, wake_id = NULL, wakes = 0`,
    threadId,
    area.projectId,
    area.subProjectId,
    JSON.stringify(buffers),
    now(),
  )
}

/** The dispatcher got the new instructions, or the board emptied its context. */
export function receivedSignInRule(app: App, threadId: string): void {
  app.db.run('UPDATE dispatchers SET needs_sign_in_rule = 0 WHERE thread_id = ?', threadId)
}

export function treeOf(app: App, { projectId, subProjectId }: AreaId): DispatcherTree {
  const { dispatcher } = areaOf(app, projectId, subProjectId)
  const rows = app.db.all<DispatcherRow>(
    'SELECT * FROM dispatchers WHERE project_id = ? AND sub_project_id IS ?',
    projectId,
    subProjectId,
  )
  const buffers = new Set(rows.flatMap((row) => JSON.parse(row.buffers_json) as string[]))
  // An earlier dispatcher can start the next one and then take over again.
  if (dispatcher !== null) buffers.delete(dispatcher)
  return { dispatcher, buffers, members: new Set([...buffers, ...rows.map((row) => row.thread_id)]) }
}

/** A buffer only waits, and a dispatcher that hangs is a loss. */
export function canStall(tree: DispatcherTree, threadId: string, kind: Stall['kind']): boolean {
  return !tree.buffers.has(threadId) && (threadId !== tree.dispatcher || kind === 'lost')
}

/**
 * What changes for a dispatcher now: a loss to save, or 'back' if its loss ended. 'wait' if another run failed, but its
 * end is not known yet. Null if all stays the same. The only place that decides it. Somebody can have started a lost
 * dispatcher again, and it failed again. That is a new loss. Only a registration ends a handover.
 */
export function nextLoss(
  row: DispatcherRow,
  turn: LastTurn,
  stall: Stall | null,
  time: number,
  awakeSince: number,
  timing: Timing,
): Loss | 'back' | 'wait' | null {
  if (row.lost_reason === 'handed_over') return null
  if (row.lost_reason === null) return lossOf(turn, stall, time, awakeSince, timing)
  if (hasRecovered(row, turn)) return 'back'
  if (turn.goneAt !== null) return row.lost_reason === 'gone' ? null : goneLoss(turn)
  const runId = turn.run?.id ?? null
  if (!isFailed(turn) || runId === row.lost_run_id) return null
  const since = failedSince(turn)
  return since === null ? 'wait' : { reason: 'failed', since, runId }
}

/** The turn is null if it cannot be read, but the thread is gone for certain. */
export function goneLoss(turn: LastTurn | null): Loss {
  return { reason: 'gone', since: turn?.goneAt ?? now(), runId: turn?.run?.id ?? null }
}

/** The first condition that is true counts. */
export function lossOf(
  turn: LastTurn,
  stall: Stall | null,
  time: number,
  awakeSince: number,
  timing: Timing,
): Loss | null {
  const runId = turn.run?.id ?? null
  if (turn.goneAt !== null) return goneLoss(turn)
  if (stall && stall.kind !== 'lost') return { reason: 'stalled', since: stall.since, runId }
  const since = failedSince(turn)
  if (since === null || time - Math.max(Date.parse(since), awakeSince) < timing.dispatcherLostMs) return null
  return { reason: 'failed', since, runId }
}

/** Null if the last turn did not fail. After a usage limit the time counts from the end of the limit. */
function failedSince(turn: LastTurn): string | null {
  const { run, resetAt } = turn
  if (!isFailed(turn) || !run?.endedAt) return null
  return resetAt !== null && Date.parse(resetAt) > Date.parse(run.endedAt) ? resetAt : run.endedAt
}

function isFailed({ run, isStopped }: LastTurn): boolean {
  return run?.status === 'failed' || (run?.status === 'interrupted' && !isStopped)
}

export function hasRecovered(row: DispatcherRow, turn: LastTurn): boolean {
  if (turn.goneAt !== null) return false
  if (row.lost_reason === 'gone') return true
  if (isFailed(turn)) return false
  const { run, lastActivityAt } = turn
  if (!run || !ACTIVE_STATUSES.includes(run.status) || run.id !== row.lost_run_id) return true
  if (WAITS_FOR_START.includes(run.status)) return false
  return lastActivityAt !== null && Date.parse(lastActivityAt) > Date.parse(row.lost_since!)
}

/**
 * A dispatcher that was lost and is now gone too keeps the message about its loss. Each other loss is a new one. No wake
 * can start one that is gone.
 */
export function saveLoss(app: App, threadId: string, loss: Loss): void {
  const isWorse =
    loss.reason === 'gone' &&
    app.db.run(`UPDATE dispatchers SET lost_reason = 'gone' WHERE thread_id = ? AND lost_reason IS NOT NULL`, threadId) > 0
  if (!isWorse) {
    app.db.run(
      `UPDATE dispatchers SET lost_reason = ?, lost_since = ?, lost_run_id = ?, alert_id = NULL WHERE thread_id = ?`,
      loss.reason,
      loss.since,
      loss.runId,
      threadId,
    )
  }
  if (loss.reason === 'gone') cancelWakes(app, areaOfDispatcher(app, threadId)!)
  reportReceivers(app)
  if (loss.reason === 'handed_over') app.log('info', 'dispatcher.handed-over', { thread: threadId })
  else app.log('warn', 'dispatcher.lost', { thread: threadId, reason: loss.reason })
}

/** The caller also calls makeBoardMessagesDue. */
export function clearLoss(app: App, threadId: string): void {
  app.db.run(
    'UPDATE dispatchers SET lost_reason = NULL, lost_since = NULL, lost_run_id = NULL, alert_id = NULL WHERE thread_id = ?',
    threadId,
  )
  reportReceivers(app)
  app.log('info', 'dispatcher.back', { thread: threadId })
}

export function countWake(app: App, threadId: string): void {
  app.db.run('UPDATE dispatchers SET wakes = wakes + 1 WHERE thread_id = ?', threadId)
}

/**
 * If a turn completed since the board ordered the last wake, the next failure is a new one. The only definition of that.
 * Other runs can follow between two checks, so the last run does not tell it. A wake that still waits was for the failure
 * before that turn. In the transaction of the caller. Returns false if the board cannot read it.
 */
export function refreshWakes(app: App, { thread_id: id, wake_id: wakeId, wakes }: DispatcherRow): boolean {
  if (wakes === 0) return true
  // The time of the order and not of the send, because the turn that orders a renewal completes between them.
  const wake = app.db.get<{ at: string }>('SELECT created_at AS at FROM messages WHERE id = ?', wakeId)
  const hasWorked = app.t3db.hasCompletedSince(id, wake?.at ?? '')
  if (hasWorked) {
    app.db.run('UPDATE dispatchers SET wakes = 0 WHERE thread_id = ?', id)
    cancelFailedWake(app, areaOfDispatcher(app, id)!)
  }
  return hasWorked !== null
}

/** The first condition for the state is the one of the index, because the table keeps all old messages. */
const cancelWaiting = (condition: string) => `UPDATE messages SET state = 'cancelled', error = NULL, waits_for_input = 0, updated_at = ?
  WHERE project_id = ? AND sub_project_id IS ? AND state IN ('pending', 'sending') AND state = 'pending' AND ${condition}`

export const CANCEL_WAKES = {
  all: cancelWaiting("news IN ('clear', 'wake')"),
  failed: cancelWaiting("news = 'wake' AND body = 'failed'"),
}

/** The area gets another dispatcher or none, or its dispatcher is gone, so nobody waits for these messages any more. */
export function cancelWakes(app: App, { projectId, subProjectId }: AreaId): void {
  app.db.run(CANCEL_WAKES.all, now(), projectId, subProjectId)
}

/** The dispatcher works again, so it needs no wake after its failed turn. */
export function cancelFailedWake(app: App, { projectId, subProjectId }: AreaId): void {
  if (app.db.run(CANCEL_WAKES.failed, now(), projectId, subProjectId) > 0) reportReceivers(app)
}

/** Who gets the messages changed, or the reason why they wait, or whether the board shows it. */
export function reportReceivers(app: App): void {
  app.db.changed('projects')
  app.db.changed('tickets')
  app.db.changed('questions')
}

import type { DispatcherInfo, HandOverInfo } from '../shared/types.ts'
import { busyAgentsBelow } from './agents.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { mainPart } from './areas.ts'
import { now } from './db.ts'
import { AppError, conflict } from './errors.ts'
import { currentDispatcher, hasHandedOver, insertDispatcher, reportReceivers, saveLoss } from './losses.ts'
import { handOverText } from './messages.ts'
import { addNote, isSendingTo, lastNotes, makeBoardMessagesDue, refreshChats } from './outbox.ts'
import { projectById, projectLabel, projectView, threadRef, type ProjectRow } from './projects.ts'

/**
 * The background agent below the orchestrator chat that gets the messages of the board in its place, so that only the
 * user starts a turn of the chat.
 */

const MAX_NOTES = 10
const MAX_AGENTS = 5
const UNREADABLE = 'The board cannot read the threads of T3 Code'

export function dispatcherInfo(app: App, project: ProjectRow, threadId: string | null): DispatcherInfo {
  // The user can have reopened or settled the chat a moment ago.
  refreshChats(app)
  const view = projectView(app, project.id)
  const dispatcher = view.dispatcher && currentDispatcher(app, view.dispatcher.id)
  return {
    project: view,
    subProject: null,
    isThisThread: view.dispatcher !== null && view.dispatcher.id === threadId,
    handedOverAt: dispatcher?.lost_reason === 'handed_over' ? dispatcher.lost_since : null,
    messages: lastNotes(app, mainPart(project.id), MAX_NOTES),
  }
}

export function registerDispatcher(app: App, actor: Actor, project: ProjectRow, replace: boolean): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const label = projectLabel(app, project.id)
    const { orchestrator_thread_id: chatId, dispatcher_thread_id: registered } = projectById(app, project.id)
    if (chatId === null) throw conflict(`${label} has no orchestrator chat. Only the user makes a chat the orchestrator.`)
    const buffers = buffersAbove(app, label, threadId, chatId)
    // The setup of a dispatcher does not use --replace, so two that start at the same time do not take turns.
    const isNeeded = registered !== null && currentDispatcher(app, registered)!.lost_reason === null
    if (isNeeded && registered !== threadId && !replace) {
      throw conflict(
        `${label} already has a dispatcher: ${threadRef(app, registered).link ?? registered}. ` +
          'Use --replace only if this agent takes over.',
      )
    }
    insertDispatcher(app, mainPart(project.id), threadId, buffers)
    saveDispatcher(app, project.id, threadId)
  })
  return dispatcherInfo(app, project, threadId)
}

function buffersAbove(app: App, label: string, threadId: string, chatId: string): string[] {
  const buffers = app.t3db.threadsAbove(threadId, chatId)
  if (buffers === null) throw new AppError('unavailable', UNREADABLE)
  if (buffers === 'outside') {
    throw forbidden(`Only an agent below the orchestrator chat of ${label} can be its dispatcher.`)
  }
  if (buffers.length === 0) {
    throw forbidden(
      'This agent is directly below the orchestrator chat, so each of its turns would wake that chat. ' +
        'Start the dispatcher through a buffer agent.',
    )
  }
  return buffers
}

/** The orchestrator chat gets the messages again. */
export function removeDispatcher(app: App, actor: Actor, project: ProjectRow): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const label = projectLabel(app, project.id)
    const { orchestrator_thread_id: chatId, dispatcher_thread_id: registered } = projectById(app, project.id)
    if (threadId !== chatId && threadId !== registered) {
      throw forbidden(`Only the orchestrator chat or the dispatcher of ${label} can remove the dispatcher.`)
    }
    if (registered === null) throw conflict(`${label} has no dispatcher.`)
    saveDispatcher(app, project.id, null)
  })
  return dispatcherInfo(app, project, threadId)
}

/** In the transaction of the caller. */
function saveDispatcher(app: App, projectId: string, threadId: string | null): void {
  app.db.run('UPDATE projects SET dispatcher_thread_id = ? WHERE id = ?', threadId, projectId)
  makeBoardMessagesDue(app, projectId)
  reportReceivers(app)
  app.log('info', 'dispatcher.changed', { project: projectId, thread: threadId })
}

/**
 * The dispatcher ends its work, so that a fresh one with an empty context can take over. Until that one registers, the
 * board keeps all messages. While an agent of the dispatcher works, T3 Code does not wake the buffer, so nothing would
 * start the next one.
 */
export function handOver(app: App, actor: Actor, project: ProjectRow): HandOverInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    if (projectById(app, project.id).dispatcher_thread_id !== threadId) {
      throw forbidden(`Only the dispatcher of ${projectLabel(app, project.id)} can hand over.`)
    }
    if (hasHandedOver(app, mainPart(project.id), threadId)) return
    checkNothingOpen(app, threadId)
    saveLoss(app, threadId, { reason: 'handed_over', since: now(), runId: null })
  })
  return { ...dispatcherInfo(app, project, threadId), instructions: handOverText(app.command) }
}

function checkNothingOpen(app: App, threadId: string): void {
  const busy = busyAgentsBelow(app, threadId, new Date())
  const own = app.t3db.openWorkOf(threadId)
  if (!busy || !own) throw new AppError('unavailable', UNREADABLE)
  if (busy.length > 0) {
    const titles = busy.slice(0, MAX_AGENTS).map((title) => `"${title}"`).join(', ')
    const more = busy.length > MAX_AGENTS ? ` and ${busy.length - MAX_AGENTS} more` : ''
    throw conflict(
      `These agents still work or wait: ${titles}${more}. End your turn with one short sentence. ` +
        'When the end of the last one wakes you, run this command again.',
    )
  }
  if (own.hasBackgroundTask) {
    throw conflict('You still have a background task. Stop it, or wait for it. Then run this command again.')
  }
  if (own.hasQueuedRun || isSendingTo(app, threadId)) {
    throw conflict(
      'One more message is on its way to you. End your turn with one short sentence. ' +
        'The message wakes you, then run this command again.',
    )
  }
}

/** The chat tells its dispatcher what it discussed with the user, or one that handed over passes on what woke it. */
export function sendNote(app: App, actor: Actor, project: ProjectRow, body: string): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const label = projectLabel(app, project.id)
    const { orchestrator_thread_id: chatId, dispatcher_thread_id: registered } = projectById(app, project.id)
    const isFromDispatcher = threadId !== chatId
    if (isFromDispatcher && !hasHandedOver(app, mainPart(project.id), threadId)) {
      throw forbidden(`Only the orchestrator chat of ${label} can send a message to the dispatcher.`)
    }
    // The note of a dispatcher that handed over then goes to the chat.
    if (registered === null && !isFromDispatcher) throw conflict(`${label} has no dispatcher.`)
    addNote(app, mainPart(project.id), body, isFromDispatcher)
    // The change event wakes the outbox.
    app.db.changed('projects')
  })
  return dispatcherInfo(app, project, threadId)
}

function forbidden(message: string): AppError {
  return new AppError('forbidden', message)
}

import type { DispatcherInfo } from '../shared/types.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { AppError, conflict } from './errors.ts'
import { insertDispatcher } from './losses.ts'
import { addNote, lastNotes, makeBoardMessagesDue } from './outbox.ts'
import { projectById, projectLabel, projectView, threadRef, type ProjectRow } from './projects.ts'

/**
 * The background agent below the orchestrator chat that gets the messages of the board in its place, so that only the
 * user starts a turn of the chat.
 */

const MAX_NOTES = 10

export function dispatcherInfo(app: App, project: ProjectRow, threadId: string | null): DispatcherInfo {
  const view = projectView(app, project.id)
  return {
    project: view,
    isThisThread: view.dispatcher !== null && view.dispatcher.id === threadId,
    messages: lastNotes(app, project.id, MAX_NOTES),
  }
}

export function registerDispatcher(app: App, actor: Actor, project: ProjectRow, replace: boolean): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const label = projectLabel(app, project.id)
    const { orchestrator_thread_id: chatId, dispatcher_thread_id: registered } = projectById(app, project.id)
    if (chatId === null) throw conflict(`${label} has no orchestrator chat. Only the user makes a chat the orchestrator.`)
    const buffers = buffersAbove(app, label, threadId, chatId)
    if (registered !== null && registered !== threadId && !replace) {
      throw conflict(
        `${label} already has a dispatcher: ${threadRef(app, registered).link ?? registered}. ` +
          'Use --replace only if this agent takes over.',
      )
    }
    insertDispatcher(app, project.id, threadId, buffers)
    saveDispatcher(app, project.id, threadId)
  })
  return dispatcherInfo(app, project, threadId)
}

function buffersAbove(app: App, label: string, threadId: string, chatId: string): string[] {
  const buffers = app.t3db.threadsAbove(threadId, chatId)
  if (buffers === null) throw new AppError('unavailable', 'The board cannot read the threads of T3 Code')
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
  app.db.changed('projects')
  // The reason why their messages wait changed.
  app.db.changed('tickets')
  app.db.changed('questions')
  app.log('info', 'dispatcher.changed', { project: projectId, thread: threadId })
}

/** The chat tells its dispatcher what it discussed with the user. */
export function sendNote(app: App, actor: Actor, project: ProjectRow, body: string): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const label = projectLabel(app, project.id)
    const { orchestrator_thread_id: chatId, dispatcher_thread_id: registered } = projectById(app, project.id)
    if (threadId !== chatId) {
      throw forbidden(`Only the orchestrator chat of ${label} can send a message to the dispatcher.`)
    }
    if (registered === null) throw conflict(`${label} has no dispatcher.`)
    addNote(app, project.id, body)
    // The change event wakes the outbox.
    app.db.changed('projects')
  })
  return dispatcherInfo(app, project, threadId)
}

function forbidden(message: string): AppError {
  return new AppError('forbidden', message)
}

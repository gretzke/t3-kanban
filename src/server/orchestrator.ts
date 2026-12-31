import type { OrchestratorInfo, Project, ProjectThread } from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import { mainPart } from './areas.ts'
import { insertChat, savedState } from './chats.ts'
import { AppError, badRequest, conflict } from './errors.ts'
import { reportReceivers } from './losses.ts'
import { makeBoardMessagesDue, refreshChats } from './outbox.ts'
import { projectById, projectLabel, projectView, showThread, threadRef, type ProjectRow } from './projects.ts'

/** The chat of each project that gets the new Todo tickets and the comments of the user. */

const MAX_LISTED = 50

export function orchestratorInfo(app: App, project: ProjectRow, threadId: string | null): OrchestratorInfo {
  // An agent asks this directly after the user reopened its chat.
  refreshChats(app)
  const view = projectView(app, project.id)
  const registered = view.orchestrator ?? view.inactiveOrchestrator
  return { project: view, subProject: null, orchestrator: view.orchestrator, isThisThread: registered?.id === threadId }
}

export async function registerOrchestrator(
  app: App,
  actor: Actor,
  project: ProjectRow,
  { replace, userAsked }: { replace: boolean; userAsked: boolean },
): Promise<OrchestratorInfo> {
  const threadId = requireThread(actor)
  if (projectById(app, project.id).orchestrator_thread_id === threadId) {
    // It writes no registration, so it cannot take the project back from a chat that the user chooses in the meantime.
    await showThread(app, threadId)
    return orchestratorInfo(app, project, threadId)
  }
  if (!userAsked) {
    throw new AppError(
      'forbidden',
      'Only the user decides which chat is the orchestrator. Nothing changed. ' +
        'Use --user-asked only if the user said in this chat that it is the orchestrator now.',
    )
  }
  await checkOrchestrator(app, project, threadId)
  // The user can have reopened the registered chat a moment ago. Not in the transaction, because a conflict undoes that.
  refreshChats(app)
  app.db.tx(() => {
    const { orchestrator_thread_id: registered } = projectById(app, project.id)
    const isNeeded = registered !== null && savedState(app, registered) === 'live'
    if (isNeeded && registered !== threadId && !replace) {
      throw conflict(
        `${projectLabel(app, project.id)} already has an orchestrator chat: ` +
          `${threadRef(app, registered).link ?? registered}. ` +
          'Use --replace only if the user wants this chat to take over.',
      )
    }
    chooseChat(app, project.id, threadId)
  })
  return orchestratorInfo(app, project, threadId)
}

export async function setOrchestrator(
  app: App,
  actor: Actor,
  projectId: string,
  threadId: string | null,
): Promise<Project> {
  requireHuman(actor)
  const project = projectById(app, projectId)
  if (threadId !== null) await checkOrchestrator(app, project, threadId)
  // The registered chat can be the chosen one, and the user can have reopened it a moment ago.
  refreshChats(app)
  app.db.tx(() => (threadId === null ? saveOrchestrator(app, project.id, null) : chooseChat(app, project.id, threadId)))
  return projectView(app, project.id)
}

/** In the transaction of the caller. A state that cannot be read does not refuse a new chat. */
function chooseChat(app: App, projectId: string, threadId: string): void {
  if (projectById(app, projectId).orchestrator_thread_id === threadId) return
  const state = app.t3db.chatState(threadId)
  if (state === 'settled') throw conflict('This chat is settled in T3 Code. Reopen it there first.')
  if (state === 'gone') throw conflict('This chat is archived or deleted in T3 Code.')
  saveOrchestrator(app, projectId, threadId)
}

async function checkOrchestrator(app: App, project: ProjectRow, threadId: string): Promise<void> {
  const shown = await showThread(app, threadId)
  if (!shown.ok) throw new AppError('unavailable', `T3 Code cannot show this chat: ${shown.error}`)
  if (!app.config.allowChildOrchestrator) checkNotDelegated(shown.data.isDelegated)
  if (shown.data.projectId !== project.id) {
    throw badRequest(
      `This chat belongs to ${projectLabel(app, shown.data.projectId)}. ` +
        'A chat can only be the orchestrator chat of its own project.',
    )
  }
}

function checkNotDelegated(isDelegated: boolean | null): void {
  if (isDelegated === null) {
    throw new AppError(
      'unavailable',
      'This T3 Code version does not say whether the chat is a delegated thread. The board cannot register it.',
    )
  }
  if (isDelegated) {
    throw new AppError(
      'forbidden',
      'A delegated thread cannot be the orchestrator chat. Run this in the main chat of the project.',
    )
  }
}

/** In the transaction of the caller. The dispatcher of another chat is not below the new one. */
export function saveOrchestrator(app: App, projectId: string, threadId: string | null): void {
  const changed = app.db.run(
    `UPDATE projects SET orchestrator_thread_id = :thread, dispatcher_thread_id = NULL
     WHERE id = :id AND orchestrator_thread_id IS NOT :thread`,
    { thread: threadId, id: projectId },
  )
  if (changed === 0) return
  if (threadId !== null) {
    insertChat(app, mainPart(projectId), threadId)
    makeBoardMessagesDue(app, projectId)
  }
  reportReceivers(app)
  app.log('info', 'orchestrator.changed', { project: projectId, thread: threadId })
}

/** The threads that the user can choose as the orchestrator chat, newest first. All of them if their states cannot be read. */
export async function projectThreads(app: App, projectId: string): Promise<ProjectThread[]> {
  const listed = await app.t3.listThreads(projectById(app, projectId).id)
  if (!listed.ok) throw new AppError('unavailable', `T3 Code cannot list the chats: ${listed.error}`)
  const states = app.t3db.chatStates(listed.data.map(({ id }) => id))
  return listed.data
    .filter(({ id }) => (states?.get(id) ?? 'live') === 'live')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_LISTED)
}

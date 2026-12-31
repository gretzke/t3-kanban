import type { OrchestratorInfo, Project, ProjectThread } from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import { AppError, badRequest, conflict } from './errors.ts'
import { makeBoardMessagesDue } from './outbox.ts'
import { projectById, projectLabel, projectView, showThread, threadRef, type ProjectRow } from './projects.ts'

/** The chat of each project that gets the new Todo tickets and the comments of the user. */

const MAX_LISTED = 50

export function orchestratorInfo(app: App, project: ProjectRow, threadId: string | null): OrchestratorInfo {
  const view = projectView(app, project.id)
  return { project: view, orchestrator: view.orchestrator, isThisThread: view.orchestrator?.id === threadId }
}

export async function registerOrchestrator(
  app: App,
  actor: Actor,
  project: ProjectRow,
  replace: boolean,
): Promise<OrchestratorInfo> {
  const threadId = requireThread(actor)
  await checkOrchestrator(app, project, threadId)
  app.db.tx(() => {
    const { orchestrator_thread_id: registered } = projectById(app, project.id)
    if (registered !== null && registered !== threadId && !replace) {
      throw conflict(
        `${projectLabel(app, project.id)} already has an orchestrator chat: ` +
          `${threadRef(app, registered).link ?? registered}. ` +
          'Use --replace only if the user wants this chat to take over.',
      )
    }
    saveOrchestrator(app, project.id, threadId)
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
  app.db.tx(() => saveOrchestrator(app, project.id, threadId))
  return projectView(app, project.id)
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
  if (threadId !== null) makeBoardMessagesDue(app, projectId)
  app.db.changed('projects')
  // The reason why their messages wait changed.
  app.db.changed('tickets')
  app.db.changed('questions')
  app.log('info', 'orchestrator.changed', { project: projectId, thread: threadId })
}

/** The threads that the user can choose as the orchestrator chat, newest first. */
export async function projectThreads(app: App, projectId: string): Promise<ProjectThread[]> {
  const listed = await app.t3.listThreads(projectById(app, projectId).id)
  if (!listed.ok) throw new AppError('unavailable', `T3 Code cannot list the chats: ${listed.error}`)
  return listed.data.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, MAX_LISTED)
}

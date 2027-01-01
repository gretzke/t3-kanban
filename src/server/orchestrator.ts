import type { OrchestratorInfo, Project, ProjectThread } from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import {
  areaOf,
  areaOfCaller,
  areaOfOrchestrator,
  areasOfProject,
  isSameArea,
  logFieldsOf,
  requestedArea,
  saveAreaThreads,
  type Area,
  type AreaId,
} from './areas.ts'
import { dropOrders, orderChat } from './chat-orders.ts'
import { insertChat, savedState } from './chats.ts'
import { AppError, badRequest, conflict } from './errors.ts'
import { cancelWakes, reportReceivers } from './losses.ts'
import { addRole, cancelRole, cancelStallsElsewhere, endLostSignIns, makeBoardMessagesDue, refreshChats, tellArea } from './outbox.ts'
import { areaLabel, projectById, projectLabel, projectView, showThread, subProjectIn, threadRef, type ProjectRow } from './projects.ts'
import { areaByName, insertSubProject, isMainPart, tellMainOrchestrator } from './sub-projects.ts'

/** A name of a sub-project selects it. One that does not exist is created with the other two values. */
export interface Registration {
  replace: boolean
  userAsked: boolean
  subProject?: string | null | undefined
  responsibility?: string | undefined
  folders?: string[] | undefined
}

/** The chat of each part of a project that gets its new Todo tickets and the comments of the user. */

const MAX_LISTED = 50

/** Without an area the one of the thread. */
export function orchestratorInfo(app: App, project: ProjectRow, threadId: string | null, named?: AreaId): OrchestratorInfo {
  // An agent asks this directly after the user reopened its chat.
  refreshChats(app)
  const view = projectView(app, project.id)
  const area = named ?? areaOfCaller(app, project.id, threadId)
  // A deleted sub-project is not in the list, so its former dispatcher sees the main part.
  const subProject = subProjectIn(view, area.subProjectId)
  const { orchestrator, inactiveOrchestrator } = subProject ?? view
  return { project: view, subProject, orchestrator, isThisThread: (orchestrator ?? inactiveOrchestrator)?.id === threadId }
}

export async function registerOrchestrator(
  app: App,
  actor: Actor,
  project: ProjectRow,
  { replace, userAsked, subProject: name = null, responsibility, folders }: Registration,
): Promise<OrchestratorInfo> {
  const threadId = requireThread(actor)
  const hasRole = responsibility !== undefined || folders !== undefined
  if (isMainPart(name) && hasRole) throw badRequest('Only a sub-project has a responsibility and folders')
  const known = registeredArea(app, project, name)
  if (known?.chat === threadId) {
    // It writes no registration, so it cannot take the project back from a chat that the user chooses in the meantime.
    await showThread(app, threadId)
    return orchestratorInfo(app, project, threadId, known)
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
  const area = app.db.tx(() => {
    const existing = registeredArea(app, project, name)
    if (existing && hasRole) {
      throw conflict(`${existing.name} exists already. Use "kanban sub-project edit" to change it.`)
    }
    const input = { name: name!, responsibility: responsibility ?? '', folders: folders ?? [] }
    const area = existing ?? insertSubProject(app, project, input)
    registerChat(app, area, threadId, replace)
    if (!existing) tellMainOrchestrator(app, actor, area)
    return area
  })
  return orchestratorInfo(app, project, threadId, area)
}

function registeredArea(app: App, project: ProjectRow, name: string | null): Area | undefined {
  return isMainPart(name) ? areaOf(app, project.id, null) : areaByName(app, project.id, name)
}

/** In the transaction of the caller. */
function registerChat(app: App, area: Area, threadId: string, replace: boolean): void {
  checkOtherAreas(app, area, threadId)
  const { chat: registered } = area
  const isNeeded = registered !== null && savedState(app, registered) === 'live'
  if (isNeeded && registered !== threadId && !replace) {
    throw conflict(
      `${areaLabel(app, area)} already has an orchestrator chat: ` +
        `${threadRef(app, registered).link ?? registered}. ` +
        'Use --replace only if the user wants this chat to take over.',
    )
  }
  chooseChat(app, area, threadId)
}

/** A chat is the orchestrator of one part of a project, so it never loses its registration by accident. */
function checkOtherAreas(app: App, area: AreaId, threadId: string): void {
  const other = areaOfOrchestrator(app, threadId)
  if (other?.chat !== threadId || other.projectId !== area.projectId || isSameArea(other, area)) return
  throw conflict(`This chat is already the orchestrator chat of ${areaLabel(app, other)}.`)
}

export async function setOrchestrator(
  app: App,
  actor: Actor,
  projectId: string,
  threadId: string | null,
  subProjectId: number | null = null,
): Promise<Project> {
  requireHuman(actor)
  const project = projectById(app, projectId)
  requestedArea(app, project.id, subProjectId)
  if (threadId !== null) await checkOrchestrator(app, project, threadId)
  // The registered chat can be the chosen one, and the user can have reopened it a moment ago.
  refreshChats(app)
  app.db.tx(() => {
    const area = requestedArea(app, project.id, subProjectId)
    if (threadId === null) return saveOrchestrator(app, project.id, null, subProjectId)
    chooseChatOf(app, area, threadId)
  })
  return projectView(app, project.id)
}

/** The user wants a new chat. The board starts it, and the schedule carries that out. */
export function startOrchestrator(app: App, actor: Actor, projectId: string, subProjectId: number | null): Project {
  requireHuman(actor)
  refreshChats(app)
  app.db.tx(() => orderChat(app, requestedArea(app, projectById(app, projectId).id, subProjectId), 'user'))
  return projectView(app, projectId)
}

/** The user chose the chat on the board, so nobody told it yet what its sub-project is responsible for. */
export function chooseChatOf(app: App, area: Area, threadId: string): void {
  checkOtherAreas(app, area, threadId)
  chooseChat(app, area, threadId)
  if (area.subProjectId !== null && area.chat !== threadId) addRole(app, area)
}

/** In the transaction of the caller. A state that cannot be read does not refuse a new chat. */
function chooseChat(app: App, area: Area, threadId: string): void {
  if (area.chat === threadId) return dropOrders(app, area)
  const state = app.t3db.chatState(threadId)
  if (state === 'settled') throw conflict('This chat is settled in T3 Code. Reopen it there first.')
  if (state === 'gone') throw conflict('This chat is archived or deleted in T3 Code.')
  saveOrchestrator(app, area.projectId, threadId, area.subProjectId)
}

export async function checkOrchestrator(app: App, project: ProjectRow, threadId: string): Promise<void> {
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
export function saveOrchestrator(
  app: App,
  projectId: string,
  threadId: string | null,
  subProjectId: number | null = null,
): void {
  const area = areaOf(app, projectId, subProjectId)
  dropOrders(app, area)
  if (area.chat === threadId) return
  saveAreaThreads(app, area, threadId, null)
  cancelWakes(app, area)
  if (subProjectId !== null) cancelRole(app, area)
  if (threadId !== null) {
    insertChat(app, area, threadId)
    cancelStallsElsewhere(app, area, threadId)
    if (subProjectId !== null) tellArea(app, area)
  }
  endLostSignIns(app)
  // Without the chat of a sub-project the main one gets its messages.
  if (threadId !== null || subProjectId !== null) makeBoardMessagesDue(app, projectId)
  reportReceivers(app)
  app.log('info', 'orchestrator.changed', { ...logFieldsOf(area), thread: threadId })
}

/**
 * The threads that the user can choose as the orchestrator chat, newest first, without the chats of other parts of the
 * project. All of them if their states cannot be read.
 */
export async function projectThreads(app: App, projectId: string, subProjectId: number | null = null): Promise<ProjectThread[]> {
  const area = requestedArea(app, projectById(app, projectId).id, subProjectId)
  const listed = await app.t3.listThreads(area.projectId)
  if (!listed.ok) throw new AppError('unavailable', `T3 Code cannot list the chats: ${listed.error}`)
  const states = app.t3db.chatStates(listed.data.map(({ id }) => id))
  const others = areasOfProject(app, area.projectId).filter((other) => !isSameArea(other, area))
  const taken = new Set(others.map(({ chat }) => chat))
  return listed.data
    .filter(({ id }) => (states?.get(id) ?? 'live') === 'live' && !taken.has(id))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_LISTED)
}

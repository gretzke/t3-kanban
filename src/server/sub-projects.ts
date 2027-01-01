import { LIMITS, type CreateSubProjectBody, type EditSubProjectBody, type SubProject } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { areaOf, areaOfOrchestrator, logFieldsOf, requestedArea, saveAreaThreads, type Area } from './areas.ts'
import { dropOrders, openStartOf, orderChat } from './chat-orders.ts'
import { now } from './db.ts'
import { AppError, badRequest, conflict, notFound } from './errors.ts'
import { checkedFolders } from './folders.ts'
import { cancelWakes, reportReceivers } from './losses.ts'
import { checkOrchestrator, chooseChatOf } from './orchestrator.ts'
import { addSubProjectNews, cancelReports, makeBoardMessagesDue, refreshChats } from './outbox.ts'
import { projectById, projectLabel, projectView, subProjectById, subProjectIn, type ProjectRow } from './projects.ts'
import { changeArea, SELECT_TICKET, type TicketRow } from './tickets.ts'

/** The parts of a project that have their own orchestrator chat: create, change and delete. */

export interface SubProjectInput {
  name: string
  responsibility: string
  folders: string[]
}

/** What an agent sends has no client id, but it says whether the user asked for the sub-project. */
export type NewSubProject = SubProjectInput & Pick<CreateSubProjectBody, 'chat'> & { clientId: string | null; userAsked: boolean }

export function areaByName(app: App, projectId: string, name: string): Area | undefined {
  const row = app.db.get<{ id: number }>(
    'SELECT id FROM sub_projects WHERE project_id = ? AND name = ? COLLATE NOCASE AND deleted_at IS NULL',
    projectId,
    name,
  )
  return row && areaOf(app, projectId, row.id)
}

/** For a request of an agent. The word none and null are the main part. */
export function namedArea(app: App, projectId: string, name: string | null): Area {
  if (isMainPart(name)) return areaOf(app, projectId, null)
  const area = areaByName(app, projectId, name)
  if (area) return area
  throw notFound(`${projectLabel(app, projectId)} has no sub-project with the name ${name}`, '"kanban sub-project list" lists them.')
}

/** As namedArea, but the main part is no answer. */
export function namedSubProject(app: App, projectId: string, name: string): Area {
  if (isMainPart(name)) throw badRequest('The main part of a project is not a sub-project')
  return namedArea(app, projectId, name)
}

export function isMainPart(name: string | null): name is null {
  return name === null || name.toLowerCase() === 'none'
}

/** In the transaction of the caller, which knows that the actor may do it. This is the only insert. */
export function insertSubProject(app: App, project: ProjectRow, input: SubProjectInput, clientId: string | null = null): Area {
  if (project.hidden) throw badRequest('The project is archived or deleted in T3 Code')
  checkName(app, project.id, input.name, null)
  checkRole(input.responsibility, input.folders)
  const { count } = app.db.get<{ count: number }>(
    'SELECT COUNT(*) AS count FROM sub_projects WHERE project_id = ? AND deleted_at IS NULL',
    project.id,
  )!
  if (count >= LIMITS.subProjects) throw conflict(`A project can have at most ${LIMITS.subProjects} sub-projects`)
  const time = now()
  const id = app.db.insert(
    `INSERT INTO sub_projects (project_id, name, responsibility, folders_json, client_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    project.id,
    input.name,
    input.responsibility.trim(),
    JSON.stringify(checkedFolders(project.root, input.folders)),
    clientId,
    time,
    time,
  )
  app.db.changed('projects')
  const area = areaOf(app, project.id, id)
  app.log('info', 'sub-project.created', logFieldsOf(area))
  return area
}

function checkName(app: App, projectId: string, name: string, ownId: number | null): void {
  if (isMainPart(name)) throw badRequest('A sub-project cannot have the name none, because the command uses it for the main part')
  const other = areaByName(app, projectId, name)
  if (!other || other.subProjectId === ownId) return
  throw conflict(`${projectLabel(app, projectId)} already has a sub-project with the name ${other.name}`)
}

function checkRole(responsibility: string, folders: string[]): void {
  if (responsibility.trim() === '' && folders.length === 0) {
    throw badRequest('Say what the sub-project is responsible for, or add a folder.')
  }
}

export async function createSubProject(app: App, actor: Actor, projectId: string, input: NewSubProject): Promise<SubProject> {
  const project = projectById(app, projectId)
  checkCreator(app, actor, project, input.userAsked)
  const { clientId, chat = 'new' } = input
  const known = clientId !== null && idOfClient(app, clientId)
  if (known) return viewOf(app, project.id, known)
  if (chat !== null && chat !== 'new') {
    // The board also refuses it before the insert, so nothing remains.
    await checkOrchestrator(app, project, chat.threadId)
    refreshChats(app)
  }
  const id = app.db.tx(() => {
    // The same request can have come twice at the same time.
    const earlier = clientId !== null && idOfClient(app, clientId)
    if (earlier) return earlier
    const area = insertSubProject(app, project, input, clientId)
    if (chat === 'new') orderChat(app, area, actor.type === 'human' ? 'user' : 'agent')
    else if (chat !== null) chooseChatOf(app, area, chat.threadId)
    tellMainOrchestrator(app, actor, area)
    return area.subProjectId!
  })
  return viewOf(app, project.id, id)
}

function checkCreator(app: App, actor: Actor, project: ProjectRow, userAsked: boolean): void {
  if (actor.type === 'human') return
  if (userAsked && isOrchestratorIn(app, actor, project.id)) return
  throw new AppError(
    'forbidden',
    'Only the user or an orchestrator that the user asked can create a sub-project. Nothing changed. ' +
      'Use --user-asked only if the user said it.',
  )
}

/** The actor is the chat or the dispatcher of a part of the project now. */
function isOrchestratorIn(app: App, actor: Actor, projectId: string): boolean {
  if (actor.type !== 'agent' || actor.threadId === null) return false
  return areaOfOrchestrator(app, actor.threadId)?.projectId === projectId
}

/** In the transaction of the caller. The main orchestrator knows of a sub-project that it created itself. */
export function tellMainOrchestrator(app: App, actor: Actor, area: Area): void {
  const { chat, dispatcher } = areaOf(app, area.projectId, null)
  const isCreator = actor.type === 'agent' && actor.threadId !== null && [chat, dispatcher].includes(actor.threadId)
  if (!isCreator) addSubProjectNews(app, area)
  // The change event also wakes the outbox.
  app.db.changed('projects')
}

function idOfClient(app: App, clientId: string): number | undefined {
  return app.db.get<{ id: number }>('SELECT id FROM sub_projects WHERE client_id = ?', clientId)?.id
}

export function listSubProjects(app: App, projectId: string): SubProject[] {
  refreshChats(app)
  return projectView(app, projectId).subProjects
}

export function subProjectView(app: App, { projectId, subProjectId }: Area): SubProject {
  refreshChats(app)
  return viewOf(app, projectId, subProjectId!)
}

function viewOf(app: App, projectId: string, id: number): SubProject {
  const view = subProjectIn(projectView(app, projectId), id)
  if (!view) throw notFound('This sub-project does not exist')
  return view
}

/** Nobody gets a message. The next message to the chat, or the command, shows the new role. */
export function editSubProject(app: App, actor: Actor, area: Area, changes: EditSubProjectBody): SubProject {
  const { projectId, subProjectId } = area
  if (subProjectId === null) throw badRequest('The main part of a project has no name and no responsibility')
  app.db.tx(() => {
    if (actor.type !== 'human' && !isOrchestratorIn(app, actor, projectId)) {
      throw new AppError('forbidden', `Only the user or an orchestrator of ${projectLabel(app, projectId)} can change a sub-project.`)
    }
    const old = subProjectById(app, subProjectId)
    const { name = old.name, responsibility = old.responsibility } = changes
    checkName(app, projectId, name, subProjectId)
    const folders = changes.folders === undefined ? old.folders : checkedFolders(projectById(app, projectId).root, changes.folders)
    checkRole(responsibility, folders)
    app.db.run(
      'UPDATE sub_projects SET name = ?, responsibility = ?, folders_json = ?, updated_at = ? WHERE id = ?',
      name,
      responsibility.trim(),
      JSON.stringify(folders),
      now(),
      subProjectId,
    )
    app.db.changed('projects')
    if (name === old.name) return
    app.db.changed('tickets')
    app.db.changed('questions')
    app.db.changed('notifications')
  })
  return viewOf(app, projectId, subProjectId)
}

/** Its tickets become ones of the main part. Its chat stays a normal T3 thread. */
export function deleteSubProject(app: App, actor: Actor, id: number): void {
  requireHuman(actor)
  refreshChats(app)
  app.db.tx(() => {
    const area = subProjectArea(app, id)
    if (openStartOf(app, area)?.state === 'starting') {
      throw conflict('The board is launching the orchestrator of this sub-project. Try again in a minute.')
    }
    dropOrders(app, area)
    const tickets = app.db.all<TicketRow>(`${SELECT_TICKET} WHERE t.sub_project_id = ? ORDER BY t.archived_at IS NOT NULL, t.id`, id)
    for (const ticket of tickets) {
      changeArea(app, actor, ticket, () => app.db.run('UPDATE tickets SET sub_project_id = NULL WHERE id = ?', ticket.id))
    }
    cancelReports(app, area)
    saveAreaThreads(app, area, null, null)
    cancelWakes(app, area)
    app.db.run('UPDATE sub_projects SET deleted_at = :time, updated_at = :time WHERE id = :id', { time: now(), id })
    makeBoardMessagesDue(app, area.projectId)
    reportReceivers(app)
    // Also a question without a ticket loses the name.
    app.db.changed('notifications')
    app.log('info', 'sub-project.deleted', logFieldsOf(area))
  })
}

/** For a request of the web app that names only the sub-project. */
export function subProjectArea(app: App, id: number): Area {
  const row = app.db.get<{ project_id: string }>('SELECT project_id FROM sub_projects WHERE id = ? AND deleted_at IS NULL', id)
  if (!row) throw notFound('This sub-project does not exist')
  return requestedArea(app, row.project_id, id)
}

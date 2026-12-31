import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import {
  STATUSES,
  type AgentContext,
  type DispatcherLoss,
  type OrchestratorState,
  type Project,
  type ProjectIcon,
  type Status,
  type SubProject,
  type ThreadRef,
} from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import type { Area } from './areas.ts'
import { stateOfChat } from './chats.ts'
import { now } from './db.ts'
import { badRequest, notFound } from './errors.ts'
import { currentDispatcher, isRepairing, isShown } from './losses.ts'
import type { Role } from './messages.ts'
import type { ChatState, T3Project } from './t3-db.ts'
import type { T3Calls, T3Result, T3Thread } from './t3-cli.ts'

/** Q-1 is a question, D-1 is a doc and S-1 is a standing task. */
const RESERVED_PREFIXES = ['Q', 'D', 'S']

export interface ProjectRow {
  id: string
  title: string
  root: string
  icon_json: string | null
  orchestrator_thread_id: string | null
  dispatcher_thread_id: string | null
  prefix: string
  hidden: number
  last_used_at: string | null
}

/** The columns of a project or of a sub-project for its OrchestratorState. */
interface ChatColumns {
  orchestrator_thread_id: string | null
  dispatcher_thread_id: string | null
  /** Null without a registered chat. */
  chat_state: ChatState | null
  chat_start: OrchestratorState['chatStart']
}

type ListedProject = ProjectRow & ChatColumns

export interface SubProjectRow {
  id: number
  project_id: string
  name: string
  responsibility: string
  folders_json: string
  orchestrator_thread_id: string | null
  dispatcher_thread_id: string | null
  deleted_at: string | null
}

type ListedSubProject = SubProjectRow & ChatColumns

/** How long the board shows that a chat did not start. */
const SHOWN_FAILURE_MS = 24 * 3_600_000

/** SQL for chat_start, for the last chat that somebody ordered. The time :shown is the limit for an old failure. */
const chatStart = (project: string, subProject: string) =>
  `(SELECT CASE WHEN state IN ('requested', 'starting') THEN 'starting' WHEN state = 'failed' AND attempt_at > :shown THEN 'failed' END
    FROM chat_starts WHERE project_id = ${project} AND COALESCE(sub_project_id, 0) = ${subProject} AND origin <> 'due'
    ORDER BY id DESC LIMIT 1)`

/** Takes over new and changed projects of T3 Code. Without the T3 database the last list stays. */
export function refreshProjects(app: App): void {
  const projects = app.t3db.readProjects()
  if (!projects) return
  app.db.tx(() => {
    const known = new Map(app.db.all<ProjectRow>('SELECT * FROM projects').map((row) => [row.id, row]))
    let changed = false
    for (const project of projects) {
      const row = known.get(project.project_id)
      known.delete(project.project_id)
      if (saveProject(app, project, row)) changed = true
    }
    for (const missing of known.values()) {
      if (missing.hidden) continue
      app.db.run('UPDATE projects SET hidden = 1, updated_at = ? WHERE id = ?', now(), missing.id)
      changed = true
    }
    if (changed) app.db.changed('projects')
  })
}

function saveProject(app: App, project: T3Project, row: ProjectRow | undefined): boolean {
  const hidden = project.archived_at || project.deleted_at ? 1 : 0
  if (!row) {
    if (hidden) return false
    app.db.run(
      `INSERT INTO projects (id, title, root, icon_json, prefix, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      project.project_id,
      project.title,
      project.workspace_root,
      project.project_icon_json,
      freePrefix(app, project.title),
      now(),
    )
    return true
  }
  const same =
    row.title === project.title &&
    row.root === project.workspace_root &&
    row.icon_json === project.project_icon_json &&
    row.hidden === hidden
  if (same) return false
  app.db.run(
    `UPDATE projects SET title = ?, root = ?, icon_json = ?, hidden = ?, updated_at = ? WHERE id = ?`,
    project.title,
    project.workspace_root,
    project.project_icon_json,
    hidden,
    now(),
    project.project_id,
  )
  return true
}

export function prefixOf(title: string): string {
  const words = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
  const prefix = words.length > 1 ? words.slice(0, 5).map((word) => word[0]).join('') : (words[0] ?? 'P').slice(0, 4)
  return prefix.toUpperCase()
}

function freePrefix(app: App, title: string): string {
  const base = prefixOf(title)
  const isFree = (prefix: string) =>
    !RESERVED_PREFIXES.includes(prefix) && !app.db.get('SELECT 1 FROM projects WHERE prefix = ?', prefix)
  let prefix = base
  for (let number = 2; !isFree(prefix); number++) prefix = `${base}${number}`
  return prefix
}

export function projectById(app: App, id: string): ProjectRow {
  const find = () => app.db.get<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)
  const known = find()
  if (known) return known
  refreshProjects(app)
  const project = find()
  if (!project) throw notFound('This T3 project does not exist')
  return project
}

/** The user chose the board of this project. */
export function openProject(app: App, actor: Actor, id: string): void {
  requireHuman(actor)
  const project = projectById(app, id)
  app.db.tx(() => {
    app.db.run('UPDATE projects SET last_opened_at = ? WHERE id = ?', now(), project.id)
    app.db.changed('projects')
  })
}

/**
 * Not archived or deleted in T3 Code, or with tickets, also archived ones. The projects with an orchestrator chat that
 * works, also only for a sub-project, come first. In both groups the project that the user opened last is the first one.
 */
export function listProjects(app: App): Project[] {
  const times = { shown: new Date(Date.now() - SHOWN_FAILURE_MS).toISOString() }
  const parts = app.db.all<ListedSubProject>(
    `SELECT s.*, ${stateOfChat('s.orchestrator_thread_id')} AS chat_state, ${chatStart('s.project_id', 's.id')} AS chat_start
     FROM sub_projects s WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE`,
    times,
  )
  const hasLivePart = new Set(parts.filter((part) => part.chat_state === 'live').map((part) => part.project_id))
  const rows = app.db.all<ListedProject>(
    `SELECT *, ${stateOfChat('orchestrator_thread_id')} AS chat_state, ${chatStart('projects.id', '0')} AS chat_start
     FROM projects WHERE hidden = 0 OR EXISTS (SELECT 1 FROM tickets WHERE project_id = projects.id)
     ORDER BY chat_state IS 'live' OR id IN (SELECT value FROM json_each(:live)) DESC, last_opened_at DESC,
       title COLLATE NOCASE, prefix`,
    { ...times, live: JSON.stringify([...hasLivePart]) },
  )
  const counts = ticketCounts(app)
  return rows.map((row) => {
    const own = parts.filter((part) => part.project_id === row.id).map((part) => toSubProject(app, part, counts))
    return toProject(app, row, rows, own, counts)
  })
}

/** What the command lists. A project that is gone in T3 Code is there only while it has open work. */
export function listProjectsForAgent(app: App): Project[] {
  const open = app.db.all<{ project_id: string }>(
    "SELECT DISTINCT project_id FROM tickets WHERE archived_at IS NULL AND status <> 'done'",
  )
  const withOpenWork = new Set(open.map((row) => row.project_id))
  return listProjects(app).filter((project) => !project.hidden || withOpenWork.has(project.id))
}

/** The key is the id of a project, with all its tickets, or of a sub-project. */
type TicketCounts = Map<string | number, Record<Status, number>>

function ticketCounts(app: App): TicketCounts {
  const counts: TicketCounts = new Map()
  const rows = app.db.all<{ project_id: string; sub_project_id: number | null; status: Status; count: number }>(
    `SELECT project_id, sub_project_id, status, COUNT(*) AS count FROM tickets
     WHERE archived_at IS NULL AND parent_id IS NULL GROUP BY project_id, sub_project_id, status`,
  )
  for (const row of rows) {
    for (const id of [row.project_id, row.sub_project_id]) {
      if (id === null) continue
      const known = counts.get(id) ?? noTickets()
      known[row.status] += row.count
      counts.set(id, known)
    }
  }
  return counts
}

function noTickets(): Record<Status, number> {
  return Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<Status, number>
}

function toProject(
  app: App,
  row: ListedProject,
  visible: ProjectRow[],
  subProjects: SubProject[],
  counts: TicketCounts,
): Project {
  return {
    id: row.id,
    prefix: row.prefix,
    title: row.title,
    label: labelOf(row, visible),
    root: row.root,
    icon: parseIcon(row.icon_json),
    hidden: row.hidden === 1,
    ...orchestratorState(app, row),
    lastUsedAt: row.last_used_at,
    counts: counts.get(row.id) ?? noTickets(),
    subProjects,
  }
}

function toSubProject(app: App, row: ListedSubProject, counts: TicketCounts): SubProject {
  return {
    id: row.id,
    name: row.name,
    responsibility: row.responsibility,
    folders: JSON.parse(row.folders_json) as string[],
    ...orchestratorState(app, row),
    counts: counts.get(row.id) ?? noTickets(),
  }
}

function orchestratorState(app: App, row: ChatColumns): OrchestratorState {
  const chat = row.orchestrator_thread_id === null ? null : threadRef(app, row.orchestrator_thread_id)
  const state = row.chat_state
  return {
    orchestrator: state === 'live' ? chat : null,
    inactiveOrchestrator: chat && state !== null && state !== 'live' ? { ...chat, reason: state } : null,
    dispatcher: row.dispatcher_thread_id === null ? null : dispatcherRef(app, row.dispatcher_thread_id, state === 'settled'),
    chatStart: row.chat_start,
  }
}

/** While the chat is settled, this is the reason why the messages wait, and not a loss of the dispatcher. */
function dispatcherRef(app: App, threadId: string, isChatSettled: boolean): Project['dispatcher'] {
  const dispatcher = currentDispatcher(app, threadId)!
  const { lost_reason: reason, lost_since: since } = dispatcher
  const time = Date.now()
  const isLost = !isChatSettled && isShown(app, dispatcher, time)
  return {
    ...threadRef(app, threadId),
    lost: isLost
      ? { reason: reason as DispatcherLoss['reason'], since: since!, isRepairing: isRepairing(app, dispatcher, time) }
      : null,
    ...(reason === 'handed_over' ? { hasHandedOver: true } : {}),
  }
}

function labelOf(row: ProjectRow, visible: ProjectRow[]): string {
  const isShared = visible.some((other) => other.id !== row.id && other.title === row.title)
  return isShared ? `${row.title} (${basename(dirname(row.root))})` : row.title
}

function parseIcon(json: string | null): ProjectIcon | null {
  if (!json) return null
  try {
    const { kind, name, color } = JSON.parse(json) as Partial<ProjectIcon>
    if (typeof kind !== 'string' || typeof name !== 'string') return null
    return { kind, name, color: typeof color === 'string' ? color : '' }
  } catch {
    return null
  }
}

export function projectLabel(app: App, id: string): string {
  return listProjects(app).find((project) => project.id === id)?.label ?? projectById(app, id).title
}

/** Its name, responsibility and folders, also of a deleted one. */
export function subProjectById(app: App, id: number): Role {
  const row = app.db.get<SubProjectRow>('SELECT * FROM sub_projects WHERE id = ?', id)
  if (!row) throw notFound('This sub-project does not exist')
  return { name: row.name, responsibility: row.responsibility, folders: JSON.parse(row.folders_json) as string[] }
}

/** For example Demo, or Demo / Web for a sub-project. */
export function areaLabel(app: App, { projectId, name }: Pick<Area, 'projectId' | 'name'>): string {
  const label = projectLabel(app, projectId)
  return name === null ? label : `${label} / ${name}`
}

export interface ProjectHints {
  /** Id, prefix, title or absolute path, from --project. */
  selector: string | null
  threadId: string | null
  paths: string[]
}

/** The project of an agent request: the selector, else the thread, else the folder. */
export async function findProject(app: App, hints: ProjectHints): Promise<ProjectRow> {
  if (hints.selector) return selectProject(app, hints.selector)
  const threadProject = hints.threadId && (await projectOfThread(app, hints.threadId))
  if (threadProject) return projectById(app, threadProject)
  const project = projectOfPaths(activeProjects(app), hints.paths)
  if (project) return project
  throw badRequest(
    'Cannot find the T3 project for this folder. Run the command inside a T3 project, ' +
      'or add --project <name, prefix or path>. "kanban projects" lists them.',
  )
}

function activeProjects(app: App): ProjectRow[] {
  return app.db.all<ProjectRow>('SELECT * FROM projects WHERE hidden = 0')
}

/** A project that is gone in T3 Code is found too if it has tickets, but an active one comes first among equal matches. */
function selectProject(app: App, selector: string): ProjectRow {
  const projects = app.db.all<ProjectRow>(
    `SELECT * FROM projects WHERE hidden = 0 OR EXISTS (SELECT 1 FROM tickets WHERE project_id = projects.id)
     ORDER BY hidden, prefix`,
  )
  const project = matchingProject(projects, selector)
  if (!project) throw notFound(`No project matches "${selector}"`, '"kanban projects" lists the projects.')
  return project
}

/** Expects the active projects first. */
function matchingProject(projects: ProjectRow[], selector: string): ProjectRow | undefined {
  const wanted = selector.toLowerCase()
  const exact = projects.find((project) => project.id === selector || project.prefix === selector)
  if (exact) return exact
  const byPath = isAbsolute(selector) && projectOfPaths(projects, [selector])
  if (byPath) return byPath
  const titled = projects.filter((project) => project.title.toLowerCase() === wanted)
  const byTitle = titled.filter((project) => project.hidden === titled[0]!.hidden)
  if (byTitle.length === 1) return byTitle[0]!
  if (byTitle.length > 1) {
    const list = byTitle.map((project) => `${project.prefix} (${project.root})`).join(', ')
    throw badRequest(`More than one project has the title "${selector}": ${list}. Use the prefix.`)
  }
  return projects.find((project) => project.prefix.toLowerCase() === wanted)
}

/** The project with the longest root that contains one of the paths. */
function projectOfPaths(projects: ProjectRow[], paths: string[]): ProjectRow | undefined {
  const targets = paths.map(realPath)
  return projects
    .map((project) => ({ project, root: realPath(project.root) }))
    .filter(({ root }) => targets.some((path) => path === root || path.startsWith(`${root}/`)))
    .sort((a, b) => b.root.length - a.root.length)[0]?.project
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export async function projectOfThread(app: App, threadId: string): Promise<string | null> {
  const known = app.db.get<{ project_id: string | null }>('SELECT project_id FROM threads WHERE thread_id = ?', threadId)
  if (known?.project_id) return known.project_id
  const shown = await showThread(app, threadId)
  return shown.ok ? shown.data.projectId : null
}

/** Asks T3 Code for a thread and keeps its link, title and project. */
export async function showThread(
  app: App,
  threadId: string,
  t3: Pick<T3Calls, 'showThread'> = app.t3,
): Promise<T3Result<T3Thread>> {
  const shown = await t3.showThread(threadId)
  if (shown.ok) {
    const { projectId, link, title } = shown.data
    app.db.tx(() => {
      const known = threadRef(app, threadId)
      app.db.run(
        `INSERT INTO threads (thread_id, project_id, link, title, seen_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET project_id = excluded.project_id,
           link = COALESCE(excluded.link, link), title = excluded.title, seen_at = excluded.seen_at`,
        threadId,
        projectId,
        link,
        title,
        now(),
      )
      if (known.title === title && known.link === (link ?? known.link)) return
      app.db.changed('projects')
      app.db.changed('tickets')
      app.db.changed('questions')
    })
  }
  return shown
}

export function threadRef(app: App, id: string): ThreadRef {
  const known = app.db.get<Omit<ThreadRef, 'id'>>('SELECT link, title FROM threads WHERE thread_id = ?', id)
  return { id, link: known?.link ?? null, title: known?.title ?? null }
}

export function projectView(app: App, id: string): Project {
  const project = listProjects(app).find((candidate) => candidate.id === id)
  if (!project) throw notFound('This T3 project does not exist')
  return project
}

/** The part of the project that an answer is about. Null for the main part. */
export function subProjectIn(project: Project, id: number | null): SubProject | null {
  return project.subProjects.find((candidate) => candidate.id === id) ?? null
}

export async function agentContext(app: App, hints: ProjectHints): Promise<AgentContext> {
  const { id } = await findProject(app, hints)
  return { project: projectView(app, id), threadId: hints.threadId }
}

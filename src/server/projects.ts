import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import { STATUSES, type AgentContext, type Project, type ProjectIcon, type Status, type ThreadRef } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { stateOfChat } from './chats.ts'
import { now } from './db.ts'
import { badRequest, notFound } from './errors.ts'
import { currentDispatcher, isShown } from './losses.ts'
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

type ListedProject = ProjectRow & {
  /** Null without a registered chat. */
  chat_state: ChatState | null
}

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
 * works come first. In both groups the project that the user opened last is the first one.
 */
export function listProjects(app: App): Project[] {
  const rows = app.db.all<ListedProject>(
    `SELECT *, ${stateOfChat('orchestrator_thread_id')} AS chat_state FROM projects WHERE hidden = 0
       OR EXISTS (SELECT 1 FROM tickets WHERE project_id = projects.id)
     ORDER BY chat_state IS 'live' DESC, last_opened_at DESC, title COLLATE NOCASE, prefix`,
  )
  const counts = ticketCounts(app)
  return rows.map((row) => toProject(app, row, rows, counts))
}

/** What the command lists. A project that is gone in T3 Code is there only while it has open work. */
export function listProjectsForAgent(app: App): Project[] {
  const open = app.db.all<{ project_id: string }>(
    "SELECT DISTINCT project_id FROM tickets WHERE archived_at IS NULL AND status <> 'done'",
  )
  const withOpenWork = new Set(open.map((row) => row.project_id))
  return listProjects(app).filter((project) => !project.hidden || withOpenWork.has(project.id))
}

function ticketCounts(app: App): Map<string, Record<Status, number>> {
  const counts = new Map<string, Record<Status, number>>()
  const rows = app.db.all<{ project_id: string; status: Status; count: number }>(
    `SELECT project_id, status, COUNT(*) AS count FROM tickets
     WHERE archived_at IS NULL AND parent_id IS NULL GROUP BY project_id, status`,
  )
  for (const row of rows) {
    const project = counts.get(row.project_id) ?? noTickets()
    project[row.status] = row.count
    counts.set(row.project_id, project)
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
  counts: Map<string, Record<Status, number>>,
): Project {
  const chat = row.orchestrator_thread_id === null ? null : threadRef(app, row.orchestrator_thread_id)
  const state = row.chat_state
  return {
    id: row.id,
    prefix: row.prefix,
    title: row.title,
    label: labelOf(row, visible),
    root: row.root,
    icon: parseIcon(row.icon_json),
    hidden: row.hidden === 1,
    orchestrator: state === 'live' ? chat : null,
    inactiveOrchestrator: chat && state !== null && state !== 'live' ? { ...chat, reason: state } : null,
    dispatcher: row.dispatcher_thread_id === null ? null : dispatcherRef(app, row.dispatcher_thread_id, state === 'settled'),
    lastUsedAt: row.last_used_at,
    counts: counts.get(row.id) ?? noTickets(),
  }
}

/** While the chat is settled, this is the reason why the messages wait, and not a loss of the dispatcher. */
function dispatcherRef(app: App, threadId: string, isChatSettled: boolean): Project['dispatcher'] {
  const { lost_reason: reason, lost_since: since, alert_id: alertId } = currentDispatcher(app, threadId)!
  const isLost = !isChatSettled && isShown(reason, alertId)
  return { ...threadRef(app, threadId), lost: isLost ? { reason: reason!, since: since! } : null }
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

export async function agentContext(app: App, hints: ProjectHints): Promise<AgentContext> {
  const { id } = await findProject(app, hints)
  return { project: projectView(app, id), threadId: hints.threadId }
}

import { LIMITS, type LookupBody, type LookupResult, type LookupTicket } from '../shared/types.ts'
import type { Actor, App } from './app.ts'
import { patchIdValue, pathList, repoPath, SELECT_COMMIT, toCommit, type CommitRow } from './commits.ts'
import { docsOfTicket } from './docs.ts'
import { badRequest } from './errors.ts'
import type { Fields } from './input.ts'
import type { OpenWakes } from './outbox.ts'
import { questionsOfTicket } from './questions.ts'
import { parentOf, ticketById } from './tickets.ts'

/** From a file or a commit to the tickets that explain it. */

const MAX_TICKETS = 50
const MAX_TICKETS_BY_FILES = 10
const HAS_A_FILE = `c.id IN (SELECT commit_id FROM commit_files WHERE path IN (SELECT value FROM json_each(:files)))`

export function lookUp(app: App, actor: Actor, projectId: string, target: LookupBody): LookupResult {
  if ('path' in target) {
    const commits = commitsOfPath(app, projectId, target.path)
    return { match: 'path', tickets: ticketsOf(app, actor, commits, MAX_TICKETS) }
  }
  const { hash, patchId, files } = target
  const byHash = commitsWhere(app, projectId, 'c.hash >= :hash AND c.hash < :end', { hash, end: `${hash}g` })
  if (byHash.length > 0) return { match: 'commit', tickets: ticketsOf(app, actor, byHash, MAX_TICKETS) }
  const byPatch = commitsWhere(app, projectId, 'c.patch_id = :patch', { patch: patchId })
  if (byPatch.length > 0) return { match: 'patch', tickets: ticketsOf(app, actor, byPatch, MAX_TICKETS) }
  const byFiles = commitsOfFiles(app, projectId, files)
  if (byFiles.length > 0) return { match: 'path', tickets: ticketsOf(app, actor, byFiles, MAX_TICKETS_BY_FILES) }
  return { match: 'commit', tickets: [] }
}

/** Newest first. */
function commitsWhere(
  app: App,
  projectId: string,
  condition: string,
  parameters: Record<string, string | null>,
): CommitRow[] {
  return app.db.all<CommitRow>(
    `${SELECT_COMMIT} JOIN tickets t ON t.id = c.ticket_id
     WHERE t.project_id = :project AND ${condition}
     ORDER BY c.committed_at DESC, c.id DESC`,
    { project: projectId, ...parameters },
  )
}

/** The commits that changed this file, or a file below this folder. */
function commitsOfPath(app: App, projectId: string, path: string): CommitRow[] {
  if (path === '') return commitsWhere(app, projectId, 'TRUE', {})
  // "0" is the next character after "/".
  const condition = `c.id IN (SELECT commit_id FROM commit_files WHERE path = :path OR (path >= :start AND path < :end))`
  return commitsWhere(app, projectId, condition, { path, start: `${path}/`, end: `${path}0` })
}

/** The commits of the ticket with the most of these files come first. */
function commitsOfFiles(app: App, projectId: string, files: string[]): CommitRow[] {
  const parameters = { files: JSON.stringify(files) }
  const common = new Map(
    app.db
      .all<{ ticket_id: number; files: number }>(
        `SELECT c.ticket_id, COUNT(DISTINCT path) AS files
         FROM commit_files JOIN commits c ON c.id = commit_id JOIN tickets t ON t.id = c.ticket_id
         WHERE t.project_id = :project AND path IN (SELECT value FROM json_each(:files)) GROUP BY c.ticket_id`,
        { project: projectId, ...parameters },
      )
      .map((row) => [row.ticket_id, row.files]),
  )
  return commitsWhere(app, projectId, HAS_A_FILE, parameters).sort(
    (a, b) => common.get(b.ticket_id)! - common.get(a.ticket_id)!,
  )
}

/** Keeps the order in which the tickets occur in the commits. */
function ticketsOf(app: App, actor: Actor, commits: CommitRow[], max: number): LookupTicket[] {
  const wakes: OpenWakes = new Map()
  return [...Map.groupBy(commits, (commit) => commit.ticket_id)].slice(0, max).map(([id, matching]) => {
    const ticket = ticketById(app, id)!
    return {
      key: ticket.key,
      title: ticket.title,
      parent: parentOf(ticket),
      status: ticket.status,
      archived: ticket.archived_at !== null,
      commits: matching.map(toCommit),
      docs: docsOfTicket(app, id),
      questions: questionsOfTicket(app, actor, id, wakes).filter((question) => question.status === 'answered'),
    }
  })
}

export function lookupTarget(fields: Fields): LookupBody {
  if ((fields.path === undefined) === (fields.hash === undefined)) {
    throw badRequest('Send either "path" or "hash"')
  }
  if (fields.path !== undefined) return { path: repoPath(fields.path) }
  const hash = typeof fields.hash === 'string' ? fields.hash.toLowerCase() : ''
  if (!/^[0-9a-f]{7,64}$/.test(hash)) throw badRequest('"hash" must have 7 to 64 hex characters')
  return { hash, patchId: patchIdValue(fields.patchId), files: pathList(fields.files ?? [], LIMITS.lookupFiles) }
}

import { LIMITS, type AddCommitsResult, type Commit, type NewCommit } from '../shared/types.ts'
import type { Actor, App } from './app.ts'
import { now } from './db.ts'
import { badRequest } from './errors.ts'
import { cutToLine, type Fields } from './input.ts'
import { ticketByKey, touchTicket, type TicketRow } from './tickets.ts'

/** The commits of a ticket. The command reads them from git, the server never does. */

export interface CommitRow {
  id: number
  ticket_id: number
  hash: string
  subject: string
  committed_at: string
  file_count: number
}

export const SELECT_COMMIT = `SELECT c.id, c.ticket_id, c.hash, c.subject, c.committed_at,
    (SELECT COUNT(*) FROM commit_files WHERE commit_id = c.id) AS file_count
  FROM commits c`

export function toCommit(row: CommitRow): Commit {
  return { hash: row.hash, subject: row.subject, committedAt: row.committed_at, fileCount: row.file_count }
}

export function commitsOfTicket(app: App, ticketId: number): Commit[] {
  return app.db
    .all<CommitRow>(`${SELECT_COMMIT} WHERE c.ticket_id = ? ORDER BY c.committed_at DESC, c.id DESC`, ticketId)
    .map(toCommit)
}

export function addCommits(app: App, actor: Actor, key: string, commits: NewCommit[]): AddCommitsResult {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    const result: AddCommitsResult = { added: 0, replaced: 0, known: 0 }
    for (const commit of commits) result[saveCommit(app, actor, ticket, commit)]++
    if (result.added + result.replaced > 0) touchTicket(app, ticket)
    return result
  })
}

/** A commit with the patch id of one that the ticket has is the same change after a rebase. */
function saveCommit(app: App, actor: Actor, ticket: TicketRow, commit: NewCommit): keyof AddCommitsResult {
  if (app.db.get('SELECT 1 FROM commits WHERE ticket_id = ? AND hash = ?', ticket.id, commit.hash)) return 'known'
  const replaced = app.db.run('DELETE FROM commits WHERE ticket_id = ? AND patch_id = ?', ticket.id, commit.patchId)
  const id = app.db.insert(
    `INSERT INTO commits (ticket_id, hash, patch_id, subject, committed_at, thread_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ticket.id,
    commit.hash,
    commit.patchId,
    commit.subject,
    commit.committedAt,
    actor.type === 'agent' ? actor.threadId : null,
    now(),
  )
  for (const path of commit.files) {
    app.db.run('INSERT OR IGNORE INTO commit_files (commit_id, path) VALUES (?, ?)', id, path)
  }
  return replaced > 0 ? 'replaced' : 'added'
}

/* Values of a request. */

export function commitsField(fields: Fields): NewCommit[] {
  const values = fields.commits
  if (!Array.isArray(values) || values.length === 0) throw badRequest('"commits" must be a list with commits')
  if (values.length > LIMITS.commitsPerRequest) {
    throw badRequest(`"commits" has too many entries. The limit is ${LIMITS.commitsPerRequest}.`)
  }
  const commits = values.map(toNewCommit)
  const files = commits.reduce((sum, commit) => sum + commit.files.length, 0)
  if (files > LIMITS.filesPerRequest) {
    throw badRequest(`The commits have too many files. The limit is ${LIMITS.filesPerRequest} in one request.`)
  }
  return commits
}

function toNewCommit(value: unknown): NewCommit {
  if (typeof value !== 'object' || value === null) throw badRequest('Each commit must be an object')
  const { hash, patchId, subject, committedAt, files } = value as Fields
  const time = typeof committedAt === 'string' ? Date.parse(committedAt) : NaN
  if (Number.isNaN(time)) throw badRequest('"committedAt" must be a date')
  if (typeof subject !== 'string') throw badRequest('"subject" must be a text')
  return {
    hash: fullHash('hash', hash),
    patchId: patchIdValue(patchId),
    subject: cutToLine(subject, LIMITS.commitSubject),
    committedAt: new Date(time).toISOString(),
    files: pathList(files, LIMITS.filesPerRequest),
  }
}

function fullHash(name: string, value: unknown): string {
  if (typeof value !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) {
    throw badRequest(`"${name}" must have 40 or 64 hex characters`)
  }
  return value
}

export function patchIdValue(value: unknown): string | null {
  return value === null || value === undefined ? null : fullHash('patchId', value)
}

export function pathList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) throw badRequest('"files" must be a list of paths')
  if (value.length > max) throw badRequest(`"files" has too many entries. The limit is ${max}.`)
  return value.map((path) => {
    if (path === '') throw badRequest('A path must not be empty')
    return repoPath(path)
  })
}

/** In one Unicode form, because macOS and git can write the same name in two forms. */
export function repoPath(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('A path must be a text')
  if (value.length > LIMITS.commitPath) {
    throw badRequest(`A path is too long. The limit is ${LIMITS.commitPath} characters.`)
  }
  if (/[\0\r\n]/.test(value)) throw badRequest('A path must not contain a line break or a NUL character')
  return value.normalize('NFC')
}

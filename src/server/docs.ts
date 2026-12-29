import type { Author, Doc, DocSummary, DocVersion, UpdateDocResult } from '../shared/types.ts'
import type { Actor, App } from './app.ts'
import { now } from './db.ts'
import { notFound } from './errors.ts'
import { ticketByKey, touchTicket } from './tickets.ts'

/** The rationale of a ticket as Markdown. An update adds a version, and no version ever changes. */

interface DocRow {
  number: number
  ticket_id: number
  ticket_key: string
  title: string
  version: number
  author: Author
  created_at: string
  updated_at: string
}

interface VersionRow {
  version: number
  title: string
  body: string
  author: Author
  thread_id: string | null
  created_at: string
}

/** Each doc with its newest version. */
const SELECT_DOC = `SELECT d.number, d.ticket_id, d.created_at, p.prefix || '-' || t.number AS ticket_key,
    v.title, v.version, v.author, v.created_at AS updated_at
  FROM docs d JOIN tickets t ON t.id = d.ticket_id JOIN projects p ON p.id = t.project_id
    JOIN doc_versions v ON v.doc_number = d.number
      AND v.version = (SELECT MAX(version) FROM doc_versions WHERE doc_number = d.number)`

function docByKey(app: App, key: string): DocRow {
  const match = /^d-(\d{1,15})$/i.exec(key)
  const doc = match && app.db.get<DocRow>(`${SELECT_DOC} WHERE d.number = ?`, Number(match[1]))
  if (!doc) throw notFound(`Doc ${key} does not exist`)
  return doc
}

function toSummary(row: DocRow): DocSummary {
  return {
    key: `D-${row.number}`,
    ticketKey: row.ticket_key,
    title: row.title,
    version: row.version,
    author: row.author,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function versionOf(app: App, number: number, version: number): VersionRow {
  const row = app.db.get<VersionRow>('SELECT * FROM doc_versions WHERE doc_number = ? AND version = ?', number, version)
  if (!row) throw notFound(`D-${number} has no version ${version}`)
  return row
}

export function getDoc(app: App, key: string, version?: number): Doc {
  const row = docByKey(app, key)
  const shown = versionOf(app, row.number, version ?? row.version)
  return {
    ...toSummary(row),
    title: shown.title,
    author: shown.author,
    body: shown.body,
    shownVersion: shown.version,
    versions: app.db.all<DocVersion>(
      `SELECT version, title, author, thread_id AS threadId, created_at AS createdAt
       FROM doc_versions WHERE doc_number = ? ORDER BY version DESC`,
      row.number,
    ),
  }
}

export function docsOfTicket(app: App, ticketId: number): DocSummary[] {
  return app.db.all<DocRow>(`${SELECT_DOC} WHERE d.ticket_id = ? ORDER BY d.number`, ticketId).map(toSummary)
}

export function docsOfProject(app: App, projectId: string): DocSummary[] {
  return app.db.all<DocRow>(`${SELECT_DOC} WHERE t.project_id = ? ORDER BY d.number`, projectId).map(toSummary)
}

export function addDoc(app: App, actor: Actor, ticketKey: string, content: { title: string; body: string }): Doc {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, ticketKey)
    const number = app.db.insert('INSERT INTO docs (ticket_id, created_at) VALUES (?, ?)', ticket.id, now())
    insertVersion(app, actor, number, 1, content)
    touchTicket(app, ticket)
    return getDoc(app, `D-${number}`)
  })
}

export function updateDoc(
  app: App,
  actor: Actor,
  key: string,
  changes: { title?: string; body?: string },
): UpdateDocResult {
  return app.db.tx(() => {
    const row = docByKey(app, key)
    const newest = versionOf(app, row.number, row.version)
    const content = { title: changes.title ?? newest.title, body: changes.body ?? newest.body }
    const changed = content.title !== newest.title || content.body !== newest.body
    if (changed) {
      insertVersion(app, actor, row.number, row.version + 1, content)
      touchTicket(app, { id: row.ticket_id, key: row.ticket_key })
    }
    return { doc: getDoc(app, key), changed }
  })
}

function insertVersion(
  app: App,
  actor: Actor,
  number: number,
  version: number,
  { title, body }: { title: string; body: string },
): void {
  app.db.run(
    `INSERT INTO doc_versions (doc_number, version, title, body, author, thread_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    number,
    version,
    title,
    body,
    actor.type,
    actor.type === 'agent' ? actor.threadId : null,
    now(),
  )
}

export function deleteDoc(app: App, actor: Actor, key: string): void {
  app.db.tx(() => {
    const row = docByKey(app, key)
    app.db.run('DELETE FROM docs WHERE number = ?', row.number)
    touchTicket(app, { id: row.ticket_id, key: row.ticket_key })
    app.log('info', 'doc.deleted', { key: `D-${row.number}`, by: actor.type })
  })
}

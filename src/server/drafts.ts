import { isEmptyDraft } from '../shared/drafts.ts'
import type { Draft, DraftContent, SaveDraftBody } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { AppError, badRequest } from './errors.ts'
import { FREE, removeFilesAfterCommit, toMedia, type MediaRow } from './media.ts'

interface DraftRow {
  id: string
  version: number
  content_json: string
  writer: string
  writer_since: number
  writer_seq: number
  updated_at: string
}

/** The browser keeps the text as a separate draft only after this error. */
const draftConflict = (message: string) => new AppError('draft_conflict', message)
const changedElsewhere = () => draftConflict('This draft changed on another device')

export function listDrafts(app: App, actor: Actor): Draft[] {
  requireHuman(actor)
  return app.db
    .all<DraftRow>('SELECT * FROM drafts ORDER BY updated_at DESC, created_at DESC, id')
    .map((row) => toDraft(app, actor, row))
}

export function getDraft(app: App, actor: Actor, id: string): Draft {
  requireHuman(actor)
  const row = draftById(app, id)
  if (!row) throw gone(app, id)
  return toDraft(app, actor, row)
}

export function saveDraft(app: App, actor: Actor, id: string, body: SaveDraftBody): Draft {
  requireHuman(actor)
  const { baseVersion, writer, seq, mediaIds, ...content } = body
  // With the ids of the request: if a file is gone, the answer tells it to the form.
  if (isEmptyDraft(content, mediaIds.length)) throw badRequest('The draft is empty')
  return app.db.tx(() => {
    const files = usableFiles(app, mediaIds)
    const json = JSON.stringify(content)
    const time = now()
    const row = draftById(app, id)
    const isEmpty = isEmptyDraft(content, files.length)
    const nothing: Draft = { ...content, id, version: 0, files: [], updatedAt: time }
    if (!row) {
      if ((baseVersion !== 0 && !isEmpty) || ticketOfDraft(app, id)) throw gone(app, id)
      if (isEmpty) return nothing
      app.db.run(
        `INSERT INTO drafts (id, version, content_json, writer, writer_since, writer_seq, created_at, updated_at)
         VALUES (?, 1, ?, ?, 0, ?, ?, ?)`,
        id,
        json,
        writer,
        seq,
        time,
        time,
      )
    } else {
      const isSame = row.content_json === json && files.join() === filesOf(app, id).map((file) => file.id).join()
      if (isSame) {
        if (row.writer === writer) {
          app.db.run('UPDATE drafts SET writer_seq = MAX(writer_seq, ?) WHERE id = ?', seq, id)
        } else if (row.version === baseVersion) {
          // An undo. The save before it can still be on its way.
          app.db.run(
            'UPDATE drafts SET writer = ?, writer_since = version, writer_seq = ? WHERE id = ?',
            writer,
            seq,
            id,
          )
        }
        return toDraft(app, actor, row)
      }
      if (!fits(row, baseVersion, writer, seq)) throw changedElsewhere()
      if (isEmpty) {
        removeDraft(app, id)
        return nothing
      }
      app.db.run(
        `UPDATE drafts SET version = version + 1, content_json = ?, writer = ?, writer_since = ?, writer_seq = ?,
         updated_at = ? WHERE id = ?`,
        json,
        writer,
        row.writer === writer ? row.writer_since : row.version,
        seq,
        time,
        id,
      )
      app.db.run('DELETE FROM draft_media WHERE draft_id = ?', id)
    }
    files.forEach((file, position) =>
      app.db.run('INSERT INTO draft_media (draft_id, media_id, position) VALUES (?, ?, ?)', id, file, position),
    )
    app.db.changed('drafts')
    return toDraft(app, actor, draftById(app, id)!)
  })
}

export function deleteDraft(app: App, actor: Actor, id: string, version: number, writer: string, seq: number): void {
  requireHuman(actor)
  app.db.tx(() => {
    const row = draftById(app, id)
    if (!row) return
    if (!fits(row, version, writer, seq)) throw changedElsewhere()
    removeDraft(app, id)
  })
}

/** Also removes its files that nothing else uses. */
function removeDraft(app: App, id: string): void {
  const files = filesOf(app, id).map((file) => file.id)
  app.db.run('DELETE FROM drafts WHERE id = ?', id)
  const unused = files.filter(
    (file) => !isInDraft(app, file) && app.db.run(`DELETE FROM media WHERE id = ? AND ${FREE}`, file) > 0,
  )
  removeFilesAfterCommit(app, unused)
  app.db.changed('drafts')
}

/** Removes the draft that becomes a ticket, but not its files. It runs in the transaction of the caller. */
export function takeDraft(app: App, actor: Actor, id: string, version: number): void {
  requireHuman(actor)
  const row = draftById(app, id)
  if (!row) throw gone(app, id)
  if (row.version !== version) throw changedElsewhere()
  app.db.run('DELETE FROM drafts WHERE id = ?', id)
  app.db.changed('drafts')
}

export function isInDraft(app: App, mediaId: string): boolean {
  return app.db.get('SELECT 1 FROM draft_media WHERE media_id = ?', mediaId) !== undefined
}

/** A draft that had only this file disappears. The versions stay, because no text changed. */
export function removeFromDrafts(app: App, mediaId: string): void {
  const rows = app.db.all<DraftRow>(
    'SELECT * FROM drafts WHERE id IN (SELECT draft_id FROM draft_media WHERE media_id = ?)',
    mediaId,
  )
  if (rows.length === 0) return
  app.db.run('DELETE FROM draft_media WHERE media_id = ?', mediaId)
  for (const { id, content_json } of rows) {
    const content = JSON.parse(content_json) as DraftContent
    if (isEmptyDraft(content, filesOf(app, id).length)) app.db.run('DELETE FROM drafts WHERE id = ?', id)
  }
  app.db.changed('drafts')
}

/** A form also fits if only its own changes came after the version that it knows, because an answer can get lost. */
function fits(row: DraftRow, version: number, writer: string, seq: number): boolean {
  if (row.writer !== writer) return row.version === version
  // The form of an older request is gone or has sent a newer one.
  return seq > row.writer_seq && version >= row.writer_since
}

function gone(app: App, id: string): AppError {
  const key = ticketOfDraft(app, id)
  return draftConflict(key ? `This draft is now ${key}` : 'This draft was deleted')
}

/** Earlier versions of the web app used the id of the draft as the client id. */
function ticketOfDraft(app: App, id: string): string | undefined {
  return app.db.get<{ key: string }>(
    `SELECT p.prefix || '-' || t.number AS key FROM tickets t JOIN projects p ON p.id = t.project_id
     WHERE t.draft_id = :id OR t.client_id = :id`,
    { id },
  )?.key
}

function draftById(app: App, id: string): DraftRow | undefined {
  return app.db.get<DraftRow>('SELECT * FROM drafts WHERE id = ?', id)
}

function filesOf(app: App, id: string): MediaRow[] {
  return app.db.all<MediaRow>(
    'SELECT media.* FROM draft_media JOIN media ON media.id = media_id WHERE draft_id = ? ORDER BY position',
    id,
  )
}

/** Without files that are gone or that belong to a ticket, a comment or a question. */
function usableFiles(app: App, ids: string[]): string[] {
  return [...new Set(ids)].filter((id) => app.db.get(`SELECT 1 FROM media WHERE id = ? AND ${FREE}`, id))
}

function toDraft(app: App, actor: Actor, row: DraftRow): Draft {
  return {
    ...(JSON.parse(row.content_json) as DraftContent),
    id: row.id,
    version: row.version,
    files: filesOf(app, row.id).map((file) => toMedia(app, file, actor)),
    updatedAt: row.updated_at,
  }
}

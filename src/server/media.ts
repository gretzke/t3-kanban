import { execFile, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, join, parse } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { Media, MediaKind } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { isInDraft, removeFromDrafts } from './drafts.ts'
import { AppError, badRequest, messageOf, notFound } from './errors.ts'
import { hasControlCharacter } from './input.ts'

const MAX_FILE_NAME_BYTES = 120
const MAX_EXTENSION_BYTES = 16
const MAX_NAME_LENGTH = 255
const PREVIEW_TIMEOUT_MS = 30_000
const PREVIEW_SIZE = '1600'
const ABANDONED_MS = 24 * 3_600_000
const UNKNOWN_TYPE = 'application/octet-stream'
const MEDIA_POLICY = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox"

/** Only these types show in the browser. All others, also svg, html and pdf, are downloads. */
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
}

export interface MediaRow {
  id: string
  name: string
  file_name: string
  mime: string
  size: number
  ticket_id: number | null
  comment_id: number | null
  question_id: number | null
  preview: 'none' | 'pending' | 'ready' | 'failed'
  created_at: string
}

type OwnerColumn = 'ticket_id' | 'comment_id' | 'question_id'

export function isMediaId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value)
}

/** The path comes from the row, never from a request. */
export function mediaPath(app: App, row: Pick<MediaRow, 'id' | 'file_name'>): string {
  return join(app.home, 'media', row.id, row.file_name)
}

function previewPath(app: App, id: string): string {
  return join(app.home, 'previews', `${id}.jpg`)
}

function extensionOf(name: string): string {
  const extension = parse(name).ext
  return Buffer.byteLength(extension) <= MAX_EXTENSION_BYTES ? extension : ''
}

/** A name that is safe on disk and keeps its extension. */
export function safeFileName(name: string, typeHint: string): string {
  const lastPart = name.split(/[/\\]/).at(-1)!
  const cleaned = lastPart
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} ._-]/gu, '_')
    .replace(/^[. ]+/, '')
  const base = cleaned === '' ? 'file' : cleaned
  const extension = extensionOf(base) || extensionOfType(typeHint)
  const stem = extensionOf(base) ? base.slice(0, -extension.length) : base
  return cutToBytes(stem, MAX_FILE_NAME_BYTES - Buffer.byteLength(extension)) + extension
}

function extensionOfType(typeHint: string): string {
  const type = typeHint.split(';')[0]!.trim().toLowerCase()
  const known = Object.entries(TYPES).find(([, mime]) => mime === type)
  return known ? `.${known[0]}` : ''
}

function cutToBytes(value: string, max: number): string {
  let result = ''
  let size = 0
  for (const character of value) {
    size += Buffer.byteLength(character)
    if (size > max) break
    result += character
  }
  return result
}

function mimeOf(fileName: string): string {
  return TYPES[parse(fileName).ext.slice(1).toLowerCase()] ?? UNKNOWN_TYPE
}

function kindOf(mime: string): MediaKind {
  const group = mime.split('/')[0]
  return group === 'image' || group === 'video' || group === 'audio' ? group : 'file'
}

export function toMedia(app: App, row: MediaRow, actor: Actor): Media {
  const media: Media = {
    id: row.id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    kind: kindOf(row.mime),
    url: `/media/${row.id}`,
    previewUrl: row.preview === 'ready' ? `/media/${row.id}/preview` : null,
    createdAt: row.created_at,
  }
  return actor.type === 'agent' ? { ...media, path: mediaPath(app, row) } : media
}

export function mediaOf(app: App, column: OwnerColumn, ownerId: number): MediaRow[] {
  return app.db.all<MediaRow>(`SELECT * FROM media WHERE ${column} = ? ORDER BY created_at, rowid`, ownerId)
}

/** A file that no ticket, comment or question has. */
export const FREE = 'ticket_id IS NULL AND comment_id IS NULL AND question_id IS NULL'

/**
 * Gives uploaded files to a ticket, a comment or a question. It runs in the transaction of the caller. Only the user
 * can take a file out of the drafts.
 */
export function assignMedia(app: App, actor: Actor, ids: string[], column: OwnerColumn, ownerId: number): void {
  for (const id of new Set(ids)) {
    const isAllowed = actor.type === 'human' || !isInDraft(app, id)
    const changed = isAllowed && app.db.run(
      `UPDATE media SET ${column} = ? WHERE id = ? AND ${FREE}`,
      ownerId,
      id,
    )
    if (!changed) throw badRequest('A file in "mediaIds" does not exist or is already in use')
    removeFromDrafts(app, id)
  }
}

/** Removes the files of deleted rows after the commit. */
export function removeFilesAfterCommit(app: App, ids: string[]): void {
  app.db.afterCommit(() => {
    for (const id of ids) {
      removeFiles(app, id).catch((error) => app.log('error', 'media.remove', { id, error: messageOf(error) }))
    }
  })
}

async function removeFiles(app: App, id: string): Promise<void> {
  if (!isMediaId(id)) throw new Error('Not a media id')
  await rm(join(app.home, 'media', id), { recursive: true, force: true })
  await rm(previewPath(app, id), { force: true })
}

export function deleteMedia(app: App, actor: Actor, id: string): void {
  requireHuman(actor)
  app.db.tx(() => {
    const row = app.db.get<MediaRow>('SELECT * FROM media WHERE id = ?', id)
    if (!row) throw notFound('This file does not exist')
    removeFromDrafts(app, id)
    app.db.run('DELETE FROM media WHERE id = ?', id)
    removeFilesAfterCommit(app, [id])
    reportOwnerChange(app, row)
  })
}

function reportOwnerChange(app: App, row: MediaRow): void {
  if (row.ticket_id ?? row.comment_id) app.db.changed('tickets')
  if (row.question_id) app.db.changed('questions')
  if (isInDraft(app, row.id)) app.db.changed('drafts')
}

export async function uploadMedia(app: App, actor: Actor, req: IncomingMessage): Promise<Media> {
  const maxBytes = app.config.maxUploadMB * 1024 * 1024
  const tooLarge = () => new AppError('too_large', `The file is larger than ${app.config.maxUploadMB} MB`)
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) throw tooLarge()
  const typeHint = req.headers['content-type'] ?? ''
  const name = uploadName(req)
  const fileName = safeFileName(name, typeHint)
  const id = randomBytes(16).toString('hex')
  const temporary = join(app.home, 'media', `tmp-${id}`)

  await mkdir(temporary, { recursive: true, mode: 0o700 })
  try {
    const size = await receive(req, join(temporary, fileName), maxBytes, tooLarge)
    if (size === 0) throw badRequest('The file is empty')
    await rename(temporary, join(app.home, 'media', id))
    return toMedia(app, insertMedia(app, actor, { id, name, fileName, size }), actor)
  } catch (error) {
    await rm(temporary, { recursive: true, force: true })
    throw error
  }
}

function uploadName(req: IncomingMessage): string {
  let name: string
  try {
    name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'file'))
  } catch {
    throw badRequest('X-File-Name must be percent-encoded UTF-8')
  }
  if (hasControlCharacter(name)) throw badRequest('The file name must not contain control characters')
  return name.slice(0, MAX_NAME_LENGTH)
}

async function receive(
  req: IncomingMessage,
  file: string,
  maxBytes: number,
  tooLarge: () => AppError,
): Promise<number> {
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > maxBytes) done(tooLarge())
      else done(null, chunk)
    },
  })
  const target = createWriteStream(file, { flags: 'wx', mode: 0o600 })
  // The request stays open after an error, so that the client gets the answer.
  await pipeline(req.iterator({ destroyOnReturn: false }), counter, target)
  const handle = await open(file, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  return size
}

function insertMedia(
  app: App,
  actor: Actor,
  file: { id: string; name: string; fileName: string; size: number },
): MediaRow {
  const mime = mimeOf(file.fileName)
  const hasPreview = ['image', 'video'].includes(kindOf(mime))
  app.db.run(
    `INSERT INTO media (id, name, file_name, mime, size, created_by, preview, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    file.id,
    file.name,
    file.fileName,
    mime,
    file.size,
    actor.type,
    hasPreview ? 'pending' : 'none',
    now(),
  )
  if (hasPreview) queuePreview(app, file.id)
  return app.db.get<MediaRow>('SELECT * FROM media WHERE id = ?', file.id)!
}

function requestedMedia(app: App, id: string): MediaRow {
  const row = isMediaId(id) && app.db.get<MediaRow>('SELECT * FROM media WHERE id = ?', id)
  if (!row) throw notFound('This file does not exist')
  return row
}

export async function sendMedia(
  app: App,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  download: boolean,
): Promise<void> {
  const row = requestedMedia(app, id)
  if (download || row.mime === UNKNOWN_TYPE) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeHeaderValue(row.file_name)}`)
  }
  await sendFile(req, res, mediaPath(app, row), row.mime, `"${row.id}"`)
}

export async function sendPreview(app: App, req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const row = requestedMedia(app, id)
  if (row.preview !== 'ready') throw notFound('This file has no preview')
  await sendFile(req, res, previewPath(app, row.id), 'image/jpeg', `"${row.id}-preview"`)
}

/** Percent-encodes also the characters that encodeURIComponent keeps but RFC 5987 does not allow. */
function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

async function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  mime: string,
  etag: string,
): Promise<void> {
  const info = await stat(file).catch(() => null)
  if (!info) throw notFound('This file does not exist')
  res.setHeader('Content-Security-Policy', MEDIA_POLICY)
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('ETag', etag)
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304).end()
    return
  }
  const isCurrent = [undefined, etag].includes(req.headers['if-range'] as string | undefined)
  const range = parseRange(isCurrent ? req.headers.range : undefined, info.size)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end()
    return
  }
  const { start, end } = range ?? { start: 0, end: info.size - 1 }
  res.setHeader('Content-Type', mime)
  res.setHeader('Content-Length', end - start + 1)
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`)
  res.writeHead(range ? 206 : 200)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  // A client that stops the playback closes the connection. That is no error.
  await pipeline(createReadStream(file, { start, end }), res).catch(() => res.destroy())
}

/** One range gives a part. No range, several ranges or a broken header give null, thus the whole file. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (match[1] === '') {
    const length = Number(match[2])
    return length === 0 ? 'unsatisfiable' : { start: Math.max(0, size - length), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  if (match[2] !== '' && Number(match[2]) < start) return null
  return start >= size ? 'unsatisfiable' : { start, end }
}

let previewJobs = Promise.resolve()
let previewTool: ChildProcess | undefined
let isStopping = false

/** One preview at a time. */
function queuePreview(app: App, id: string): void {
  previewJobs = previewJobs
    .then(() => makePreview(app, id))
    .catch((error) => app.log('error', 'media.preview', { id, error: messageOf(error) }))
}

export function resumePreviews(app: App): void {
  for (const { id } of app.db.all<{ id: string }>("SELECT id FROM media WHERE preview = 'pending'")) {
    queuePreview(app, id)
  }
}

/** The preview stays pending, so the next start makes it. */
export function stopPreviews(): void {
  isStopping = true
  previewTool?.kill('SIGKILL')
}

async function makePreview(app: App, id: string): Promise<void> {
  const row = app.db.get<MediaRow>('SELECT * FROM media WHERE id = ?', id)
  if (!row) return
  await mkdir(join(app.home, 'previews'), { recursive: true, mode: 0o700 })
  const isReady = await (kindOf(row.mime) === 'video' ? previewVideo(app, row) : previewImage(app, row)).then(
    () => existsSync(previewPath(app, id)),
    () => false,
  )
  if (isStopping) return
  const changed = app.db.tx(() => {
    const current = app.db.get<MediaRow>('SELECT * FROM media WHERE id = ?', id)
    if (!current) return false
    app.db.run('UPDATE media SET preview = ? WHERE id = ?', isReady ? 'ready' : 'failed', id)
    reportOwnerChange(app, current)
    return true
  })
  if (!changed) await removeFiles(app, id)
}

function previewImage(app: App, row: MediaRow): Promise<void> {
  return convertToJpeg(mediaPath(app, row), previewPath(app, row.id))
}

async function previewVideo(app: App, row: MediaRow): Promise<void> {
  const folder = join(app.home, 'previews', `tmp-${row.id}`)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  try {
    await runTool('/usr/bin/qlmanage', ['-t', '-s', PREVIEW_SIZE, '-o', folder, mediaPath(app, row)])
    await convertToJpeg(join(folder, `${basename(row.file_name)}.png`), previewPath(app, row.id))
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

function convertToJpeg(source: string, target: string): Promise<void> {
  return runTool('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', PREVIEW_SIZE, source, '--out', target])
}

async function runTool(command: string, args: string[]): Promise<void> {
  if (isStopping) throw new Error('The server stops')
  const run = promisify(execFile)(command, args, { timeout: PREVIEW_TIMEOUT_MS, killSignal: 'SIGKILL' })
  previewTool = run.child
  await run
}

/** Removes uploads that nobody used, and leftovers of broken uploads and deletes. */
export async function sweepMedia(app: App): Promise<void> {
  const limit = Date.now() - ABANDONED_MS
  app.db.tx(() => {
    const abandoned = app.db.all<{ id: string }>(
      `SELECT id FROM media
       WHERE ${FREE} AND created_at < ? AND NOT EXISTS (SELECT 1 FROM draft_media WHERE media_id = media.id)`,
      new Date(limit).toISOString(),
    )
    for (const { id } of abandoned) app.db.run('DELETE FROM media WHERE id = ?', id)
    removeFilesAfterCommit(app, abandoned.map(({ id }) => id))
  })
  const root = join(app.home, 'media')
  for (const name of await readdir(root).catch(() => [])) {
    const isOrphan = isMediaId(name) && !app.db.get('SELECT 1 FROM media WHERE id = ?', name)
    if (!isOrphan && !/^tmp-[0-9a-f]{32}$/.test(name)) continue
    const info = await stat(join(root, name)).catch(() => null)
    if (info && info.mtimeMs < limit) await rm(join(root, name), { recursive: true, force: true })
  }
}

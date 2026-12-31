import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { deleteDraft, getDraft, listDrafts, saveDraft, takeDraft } from '../src/server/drafts.ts'
import { AppError } from '../src/server/errors.ts'
import { assignMedia, deleteMedia, resumePreviews, sweepMedia } from '../src/server/media.ts'
import { addComment, createTicket, deleteTicket, getTicket, type NewTicket } from '../src/server/tickets.ts'
import type { ChangeEvent, Draft, SaveDraftBody } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, CHAT, DEMO, errorOf, send, settle, temporaryFolder, waitFor, type Response } from './harness.ts'

const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }
const uuid = () => crypto.randomUUID() as string
const CHANGED = 'This draft changed on another device'
const DELETED = 'This draft was deleted'
/** Each request has a higher number than the one before, as in the browser. */
let requests = 0

function body(fields: Partial<SaveDraftBody> = {}): SaveDraftBody {
  return {
    title: '',
    description: '',
    projectId: 'demo',
    parentKey: null,
    status: 'todo',
    priority: 'medium',
    startInput: '',
    tags: [],
    tagInput: '',
    baseVersion: 0,
    writer: '00000000-0000-4000-8000-000000000001',
    seq: ++requests,
    mediaIds: [],
    ...fields,
  }
}

async function openApp(t: TestContext) {
  const home = temporaryFolder(t, async () => db.close())
  const db = await openDatabase(home)
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  db.run(
    "INSERT INTO projects (id, title, root, prefix, hidden, updated_at) VALUES ('old', 'Old', '/tmp/old', 'OLD', 1, '')",
  )
  const app = { home, config: loadConfig(home).config, db, log: () => {} } as unknown as App
  const events: ChangeEvent[] = []
  db.onChange = (event) => events.push(event)
  const save = (id: string, fields: Partial<SaveDraftBody>) => saveDraft(app, HUMAN, id, body(fields))
  const create = (fields: Partial<NewTicket> = {}) =>
    createTicket(app, HUMAN, {
      clientId: uuid(),
      projectId: 'demo',
      title: 'Bread',
      description: '',
      status: 'backlog',
      tags: [],
      mediaIds: [],
      claim: false,
      ...fields,
    })
  let files = 0
  /** A stored upload without its content on the disk. */
  const upload = (name = 'photo.png', hours = 0) => {
    const id = (++files).toString(16).padStart(32, '0')
    db.run(
      `INSERT INTO media (id, name, file_name, mime, size, created_by, preview, created_at)
       VALUES (?, ?, ?, 'image/png', 1, 'human', 'none', ?)`,
      id,
      name,
      name,
      new Date(Date.now() - hours * 3_600_000).toISOString(),
    )
    return id
  }
  const hasFile = (id: string) => db.get('SELECT 1 FROM media WHERE id = ?', id) !== undefined
  return { app, events, save, create, upload, hasFile }
}

const conflict = (message: string) => (error: unknown) =>
  error instanceof AppError && error.code === 'draft_conflict' && error.message === message

test('create, change, list, get and delete, and each change reports only the drafts', async (t) => {
  const { app, events, save } = await openApp(t)
  const [first, second] = [uuid(), uuid()]
  const fields = {
    title: 'Two\nlines',
    description: '  Flour \u0007',
    projectId: 'gone',
    parentKey: 'DEMO-99',
    status: 'backlog',
    priority: 'urgent',
    startInput: '2030-01-04T09:00',
    tags: Array.from({ length: 30 }, (_, index) => `tag ${index}`),
    tagInput: ' ove',
  } as const
  const stored = save(first, { ...fields, tags: [...fields.tags] })
  assert.deepEqual({ ...stored, updatedAt: '' }, { ...fields, id: first, version: 1, files: [], updatedAt: '' })
  save(second, { title: 'Second' })
  app.db.run("UPDATE drafts SET updated_at = '2030' WHERE id = ?", second)
  assert.deepEqual(listDrafts(app, HUMAN).map(({ id }) => id), [second, first])
  app.db.run("UPDATE drafts SET updated_at = '2020' WHERE id = ?", second)
  assert.deepEqual(listDrafts(app, HUMAN).map(({ id }) => id), [first, second])
  assert.equal(save(second, { title: 'Changed', baseVersion: 1 }).version, 2)
  assert.equal(getDraft(app, HUMAN, second).title, 'Changed')
  deleteDraft(app, HUMAN, second, 2, uuid(), ++requests)
  deleteDraft(app, HUMAN, second, 2, uuid(), ++requests)
  assert.throws(() => getDraft(app, HUMAN, second), conflict(DELETED))
  assert.deepEqual(events, Array.from({ length: 4 }, () => ({ topics: ['drafts'] })))
})

test('an empty draft is refused, but one text, a tag or a file is enough', async (t) => {
  const { save, upload } = await openApp(t)
  const nothing = { title: ' \n', description: ' ', parentKey: 'DEMO-1', priority: 'urgent', status: 'done' } as const
  assert.throws(() => save(uuid(), nothing), /The draft is empty/)
  for (const field of ['title', 'description', 'startInput', 'tagInput']) assert.ok(save(uuid(), { [field]: 'x' }))
  assert.ok(save(uuid(), { tags: ['x'] }))
  assert.ok(save(uuid(), { mediaIds: [upload()] }))
})

test('the same request twice changes nothing', async (t) => {
  const { events, save, upload } = await openApp(t)
  const id = uuid()
  const request = { title: 'Bread', mediaIds: [upload(), upload()] }
  const first = save(id, request)
  assert.deepEqual(save(id, request), first)
  assert.deepEqual(save(id, { ...request, writer: uuid(), baseVersion: 7 }), first)
  assert.equal(events.length, 1)
  const reversed = save(id, { ...request, baseVersion: 1, mediaIds: request.mediaIds.toReversed() })
  assert.equal(reversed.version, 2)
  assert.deepEqual(reversed.files.map((file) => file.id), request.mediaIds.toReversed())
})

test('two devices with the same version: the second one gets a conflict', async (t) => {
  const { app, save } = await openApp(t)
  const [id, mac, phone] = [uuid(), uuid(), uuid()]
  save(id, { title: 'Bread', writer: mac })
  save(id, { title: 'Bread and salt', writer: phone, baseVersion: 1 })
  assert.throws(() => save(id, { title: 'Bread and oil', writer: mac, baseVersion: 1 }), conflict(CHANGED))
  assert.throws(() => save(id, { title: 'Bread and oil', writer: mac, baseVersion: 0 }), conflict(CHANGED))
  assert.throws(() => deleteDraft(app, HUMAN, id, 1, mac, ++requests), conflict(CHANGED))
  assert.throws(() => save(id, { title: 'New here', writer: uuid(), baseVersion: 0 }), conflict(CHANGED))
  assert.equal(getDraft(app, HUMAN, id).title, 'Bread and salt')
})

test('a lost answer is no conflict with the own next text, but a change in between is', async (t) => {
  const { app, save } = await openApp(t)
  const [id, mac, phone] = [uuid(), uuid(), uuid()]
  save(id, { title: 'B', writer: mac })
  save(id, { title: 'Br', writer: mac })
  assert.equal(save(id, { title: 'Bread', writer: mac }).version, 3)
  save(id, { title: 'Bread p', writer: phone, baseVersion: 3 })
  save(id, { title: 'Bread ph', writer: phone, baseVersion: 3 })
  assert.equal(save(id, { title: 'Bread phone', writer: phone, baseVersion: 3 }).version, 6)
  assert.throws(() => save(id, { title: 'Bread mac', writer: mac, baseVersion: 3 }), conflict(CHANGED))
  save(id, { title: 'Bread mac', writer: mac, baseVersion: 6 })
  // The phone knows version 5 of its own row, but the Mac wrote after that.
  assert.throws(() => save(id, { title: 'Late', writer: phone, baseVersion: 5 }), conflict(CHANGED))
  assert.throws(() => save(id, { title: 'Late', writer: mac, baseVersion: 5 }), conflict(CHANGED))
  save(id, { title: 'Bread mac 2', writer: mac, baseVersion: 6 })
  deleteDraft(app, HUMAN, id, 6, mac, ++requests)
  assert.deepEqual(listDrafts(app, HUMAN), [])
})

test('a late request of the same form changes nothing', async (t) => {
  const { app, events, save } = await openApp(t)
  const [id, mac] = [uuid(), uuid()]
  save(id, { title: 'Bread', writer: mac, seq: 2 })
  assert.throws(() => save(id, { title: 'B', writer: mac, seq: 1 }), conflict(CHANGED))
  assert.throws(() => save(id, { title: 'B', writer: mac, seq: 2 }), conflict(CHANGED))
  // The same text again only raises the number.
  assert.equal(save(id, { title: 'Bread', writer: mac, seq: 5 }).version, 1)
  assert.equal(save(id, { title: 'Bread', writer: mac, seq: 3 }).version, 1)
  assert.throws(() => save(id, { title: 'Br', writer: mac, seq: 4 }), conflict(CHANGED))
  assert.throws(() => deleteDraft(app, HUMAN, id, 1, mac, 5), conflict(CHANGED))
  assert.equal(events.length, 1)
  // Another form starts again at 1, and the older one cannot come back with its old version.
  assert.equal(save(id, { title: 'Phone', writer: uuid(), baseVersion: 1, seq: 1 }).version, 2)
  assert.throws(() => save(id, { title: 'Bre', writer: mac, baseVersion: 1, seq: 6 }), conflict(CHANGED))
  assert.equal(getDraft(app, HUMAN, id).title, 'Phone')
})

test('an undo of another form counts as its change, so its delayed save changes nothing', async (t) => {
  const { app, events, save } = await openApp(t)
  const [id, mac, phone] = [uuid(), uuid(), uuid()]
  save(id, { title: 'Keep', writer: mac, seq: 4 })
  // The save with number 1 is still on its way.
  assert.equal(save(id, { title: 'Keep', writer: phone, baseVersion: 1, seq: 2 }).version, 1)
  assert.throws(() => save(id, { title: 'Unwanted', writer: phone, baseVersion: 1, seq: 1 }), conflict(CHANGED))
  assert.deepEqual([getDraft(app, HUMAN, id).title, events.length], ['Keep', 1])
  // An old version takes nothing over.
  assert.equal(save(id, { title: 'Keep', writer: uuid(), baseVersion: 0, seq: 9 }).version, 1)
  assert.equal(save(id, { title: 'Keep it', writer: phone, baseVersion: 1, seq: 3 }).version, 2)
  assert.throws(() => save(id, { title: 'Late', writer: mac, baseVersion: 1, seq: 5 }), conflict(CHANGED))
})

test('a draft that has only files that are gone is not stored', async (t) => {
  const { app, events, save, upload, hasFile } = await openApp(t)
  const id = uuid()
  const gone = { mediaIds: ['f'.repeat(32)] }
  const nothing = save(id, gone)
  assert.deepEqual([nothing.version, nothing.files, events, listDrafts(app, HUMAN)], [0, [], [], []])
  const file = upload()
  save(id, { title: 'Bread', mediaIds: [file] })
  assert.throws(() => save(id, { ...gone, baseVersion: 7, writer: uuid() }), conflict(CHANGED))
  assert.equal(save(id, { ...gone, baseVersion: 1 }).version, 0)
  assert.deepEqual([listDrafts(app, HUMAN), hasFile(file), events.length], [[], false, 2])
  // The answer got lost, and the browser asks again.
  assert.equal(save(id, { ...gone, baseVersion: 1 }).version, 0)
})

test('a deleted draft does not come back with an old version', async (t) => {
  const { app, save } = await openApp(t)
  const id = uuid()
  save(id, { title: 'Bread' })
  deleteDraft(app, HUMAN, id, 1, uuid(), ++requests)
  assert.throws(() => save(id, { title: 'Bread!', baseVersion: 1 }), conflict(DELETED))
})

test('only the user can use drafts', async (t) => {
  const { app, save } = await openApp(t)
  const id = uuid()
  save(id, { title: 'Bread' })
  for (const attempt of [
    () => listDrafts(app, AGENT),
    () => getDraft(app, AGENT, id),
    () => saveDraft(app, AGENT, id, body({ title: 'x', baseVersion: 1 })),
    () => deleteDraft(app, AGENT, id, 1, uuid(), ++requests),
    () => takeDraft(app, AGENT, id, 1),
  ])
    assert.throws(attempt, (error) => error instanceof AppError && error.code === 'forbidden')
  assert.equal(getDraft(app, HUMAN, id).version, 1)
})

test('the creation takes the draft, a late save does not bring it back, and a repeated request gives the ticket', async (t) => {
  const { app, events, save, create, upload } = await openApp(t)
  const [id, clientId] = [uuid(), uuid()]
  const file = upload()
  save(id, { title: 'Bread', mediaIds: [file] })
  assert.throws(() => create({ draft: { id, version: 2 } }), conflict(CHANGED))
  events.length = 0
  const input = { clientId, mediaIds: [file], draft: { id, version: 1 } }
  const ticket = create(input)
  assert.ok(events[0]!.topics.includes('drafts') && events[0]!.topics.includes('tickets'))
  assert.deepEqual(ticket.media.map((media) => media.id), [file])
  assert.deepEqual(listDrafts(app, HUMAN), [])
  assert.equal(create(input).key, ticket.key)
  const now = conflict(`This draft is now ${ticket.key}`)
  assert.throws(() => save(id, { title: 'Late' }), now)
  assert.throws(() => save(id, { title: 'Late', baseVersion: 1 }), now)
  assert.throws(() => getDraft(app, HUMAN, id), now)
  assert.throws(() => create({ draft: { id, version: 1 } }), now)
  // Earlier versions of the web app sent the id of the draft as the client id.
  assert.throws(() => save(clientId, { title: 'Late' }), now)
  assert.equal(app.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM tickets')!.count, 1)
  deleteTicket(app, HUMAN, ticket.key, { force: true, subtickets: [] })
  assert.throws(() => getDraft(app, HUMAN, id), conflict(DELETED))
})

test('a creation that fails keeps the draft and its files', async (t) => {
  const { app, events, save, create, upload } = await openApp(t)
  const id = uuid()
  const [own, used] = [upload(), upload()]
  create({ mediaIds: [used] })
  const before = save(id, { title: 'Bread', mediaIds: [own] })
  events.length = 0
  const draft = { id, version: 1 }
  const wrong: [Partial<NewTicket>, RegExp][] = [
    [{ projectId: 'old' }, /archived or deleted/],
    [{ startAt: '2020-01-01T00:00:00.000Z' }, /in the past/],
    [{ mediaIds: [own, used] }, /already in use/],
    [{ parentKey: 'DEMO-99' }, /does not exist/],
  ]
  for (const [fields, message] of wrong) {
    assert.throws(() => create({ mediaIds: [own], ...fields, draft }), message)
    assert.deepEqual(getDraft(app, HUMAN, id), before)
  }
  assert.deepEqual(events, [])
})

test('files that are gone or used are not in the draft, and the answer shows it', async (t) => {
  const { save, create, upload } = await openApp(t)
  const [used, own] = [upload(), upload()]
  create({ mediaIds: [used] })
  const ids = (draft: Draft) => draft.files.map((file) => file.id)
  const id = uuid()
  const request = { title: 'x', mediaIds: [used, own, 'f'.repeat(32), own, 'no id'] }
  assert.deepEqual(ids(save(id, request)), [own])
  assert.equal(save(id, request).version, 1)
})

test('a file in two drafts stays until the last one is gone', async (t) => {
  const { app, save, upload, hasFile } = await openApp(t)
  const [first, second, writer] = [uuid(), uuid(), uuid()]
  const file = upload()
  save(first, { mediaIds: [file] })
  save(second, { mediaIds: [file] })
  deleteDraft(app, HUMAN, first, 1, writer, ++requests)
  assert.ok(hasFile(file))
  assert.equal(getDraft(app, HUMAN, second).files.length, 1)
  deleteDraft(app, HUMAN, second, 1, writer, ++requests)
  assert.ok(!hasFile(file))
})

test('a creation takes a file out of the other drafts', async (t) => {
  const { app, save, create, upload, hasFile } = await openApp(t)
  const [own, text, only] = [uuid(), uuid(), uuid()]
  const file = upload()
  for (const [id, title] of [[own, 'Bread'], [text, 'Copy'], [only, '']] as const) save(id, { title, mediaIds: [file] })
  const { key } = create({ mediaIds: [file], draft: { id: own, version: 1 } })
  const left = listDrafts(app, HUMAN)
  assert.deepEqual(left.map(({ id, version, files }) => [id, version, files.length]), [[text, 1, 0]])
  deleteDraft(app, HUMAN, text, 1, uuid(), ++requests)
  assert.ok(hasFile(file))
  assert.equal(getTicket(app, HUMAN, key).media.length, 1)
})

test('a deleted file leaves its draft, and the drafts report it', async (t) => {
  const { app, events, save, upload } = await openApp(t)
  const [id, only] = [uuid(), uuid()]
  const file = upload()
  save(id, { title: 'Bread', mediaIds: [file] })
  save(only, { mediaIds: [file] })
  events.length = 0
  deleteMedia(app, HUMAN, file)
  assert.deepEqual(events, [{ topics: ['drafts'] }])
  assert.deepEqual(listDrafts(app, HUMAN).map((draft) => [draft.id, draft.files.length]), [[id, 0]])
})

test('the drafts report the end of a preview', async (t) => {
  const { app, events, save, upload } = await openApp(t)
  const file = upload()
  app.db.run("UPDATE media SET preview = 'pending' WHERE id = ?", file)
  save(uuid(), { mediaIds: [file] })
  events.length = 0
  resumePreviews(app)
  await waitFor('the change', () => events.length > 0)
  assert.deepEqual(events, [{ topics: ['drafts'] }])
})

test('the sweep keeps the files of drafts, however old', async (t) => {
  const { app, save, upload, hasFile } = await openApp(t)
  const [kept, abandoned] = [upload('kept.png', 72), upload('old.png', 72)]
  save(uuid(), { mediaIds: [kept] })
  await sweepMedia(app)
  assert.ok(hasFile(kept))
  assert.ok(!hasFile(abandoned))
})

test('an agent cannot take a file of a draft, but the user can', async (t) => {
  const { app, save, create, upload } = await openApp(t)
  const file = upload()
  save(uuid(), { title: 'Bread', mediaIds: [file] })
  const { key } = create()
  const refused = /does not exist or is already in use/
  const comment = { clientId: null, body: 'x', mediaIds: [file] }
  const ticket = { clientId: null, projectId: 'demo', title: 'x', description: '', status: 'todo' as const, tags: [], claim: false }
  assert.throws(() => addComment(app, AGENT, key, comment), refused)
  assert.throws(() => createTicket(app, AGENT, { ...ticket, mediaIds: [file] }), refused)
  assert.throws(() => assignMedia(app, AGENT, [file], 'question_id', 1), refused)
  assert.equal(listDrafts(app, HUMAN)[0]!.files.length, 1)
  assert.equal(addComment(app, HUMAN, key, comment).media.length, 1)
  assert.equal(listDrafts(app, HUMAN)[0]!.files.length, 0)
})

test('a database of the version before keeps its tickets and files', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, MIGRATIONS.findIndex((step) => step.includes('CREATE TABLE drafts'))))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  old.run(
    `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at)
     VALUES (1, 'demo', 1, 'Kept', 'todo', 0, 'human', '', '', '')`,
  )
  old.run(
    `INSERT INTO media (id, name, file_name, mime, size, created_by, ticket_id, preview, created_at)
     VALUES ('a', 'a.png', 'a.png', 'image/png', 1, 'human', 1, 'none', '')`,
  )
  old.close()
  const db = await openDatabase(home)
  const kept = db.get("SELECT title, media.name, draft_id FROM tickets JOIN media ON ticket_id = tickets.id")
  assert.deepEqual({ ...(kept as object) }, { title: 'Kept', name: 'a.png', draft_id: null })
  assert.deepEqual(db.all('SELECT * FROM drafts'), [])
  db.close()
})

const put = (board: Board, id: string, fields: object = {}, headers: Record<string, string> = {}) =>
  board.webRaw('PUT', `/api/drafts/${id}`, body({ projectId: DEMO, ...fields }), headers)
const json = <T>(response: Response) => JSON.parse(response.body.toString()) as T

test('the routes check each field', async (t) => {
  const board = await Board.create(t)
  const id = uuid()
  const wrong: [object, RegExp][] = [
    [{ title: 1 }, /"title" must be a text/],
    [{ title: 'x'.repeat(201) }, /"title" is too long/],
    [{ description: 'x'.repeat(50_001) }, /"description" is too long/],
    [{ tagInput: 'x'.repeat(41) }, /"tagInput" is too long/],
    [{ tags: ['x'.repeat(41)] }, /"tags" is too long/],
    [{ tags: 'x' }, /"tags" must be a list/],
    [{ tags: Array(1001).fill('x') }, /"tags" has too many/],
    [{ mediaIds: Array(1001).fill('x') }, /"mediaIds" has too many/],
    [{ projectId: 'x'.repeat(201) }, /"projectId" is too long/],
    [{ parentKey: 'x'.repeat(101) }, /"parentKey" is too long/],
    [{ startInput: 'x'.repeat(41) }, /"startInput" is too long/],
    [{ status: 'soon' }, /status must be/],
    [{ priority: 'soon' }, /priority must be/],
    [{ baseVersion: -1 }, /"baseVersion" must be/],
    [{ writer: 'me' }, /"writer" must be a UUID/],
    [{ seq: 0 }, /"seq" must be a whole number/],
  ]
  for (const [fields, message] of wrong) {
    const response = await put(board, id, { title: 'Bread', ...fields })
    assert.equal(response.status, 400, JSON.stringify(fields).slice(0, 80))
    assert.match(errorOf(response).message, message)
  }
  assert.equal((await put(board, 'no-uuid', { title: 'Bread' })).status, 400)
  assert.equal((await board.webRaw('GET', '/api/drafts/no-uuid')).status, 400)
  assert.equal((await put(board, id, { title: 'Bread' })).status, 200)
  for (const query of ['', '?version=1&seq=1', `?writer=${uuid()}`, `?version=x&writer=${uuid()}&seq=1`, `?version=1&writer=${uuid()}&seq=0`]) {
    assert.equal((await board.webRaw('DELETE', `/api/drafts/${id}${query}`)).status, 400, query)
  }
  const late = await board.webRaw('DELETE', `/api/drafts/${id}?version=9&writer=${uuid()}&seq=1`)
  assert.equal(late.status, 409)
  assert.equal(errorOf(late).code, 'draft_conflict')
  assert.equal((await board.web<Draft[]>('GET', '/api/drafts')).length, 1)
  await board.web('DELETE', `/api/drafts/${id}?version=1&writer=${uuid()}&seq=1`)
  assert.deepEqual(await board.web('GET', '/api/drafts'), [])
  const deleted = await board.webRaw('GET', `/api/drafts/${id}`)
  assert.deepEqual([deleted.status, errorOf(deleted).message], [409, DELETED])
  for (const draft of [null, 'x', { id }, { id: 'x', version: 1 }, { id, version: 0 }]) {
    const response = await board.webRaw('POST', '/api/tickets', { clientId: uuid(), projectId: DEMO, title: 'x', draft })
    assert.equal(response.status, 400, JSON.stringify(draft))
  }
})

test('a restart directly after the creation shows the ticket and no draft, and files of drafts stay or go with them', async (t) => {
  const board = await Board.create(t)
  const [id, kept] = [uuid(), uuid()]
  const page = await board.upload('page.html', '<script>alert(1)</script>')
  const drawing = await board.upload('drawing.svg', '<svg onload="alert(1)">')
  const saved = json<Draft>(await put(board, kept, { title: 'Oven', mediaIds: [page.id, drawing.id] }))
  for (const file of saved.files) {
    const { headers } = await board.webRaw('GET', file.url)
    assert.equal(headers['content-type'], 'application/octet-stream')
    assert.match(String(headers['content-disposition']), /^attachment/)
    assert.match(String(headers['content-security-policy']), /sandbox/)
    assert.equal(headers['x-content-type-options'], 'nosniff')
  }
  await put(board, id, { title: 'Bread' })
  const { key } = await board.createTicket('Bread', { draft: { id, version: 1 }, status: 'backlog' })
  await board.kill()
  const database = await openDatabase(board.home)
  database.run("UPDATE media SET created_at = '2020-01-01T00:00:00.000Z'")
  database.close()
  await board.start()
  assert.equal((await board.ticket(key)).title, 'Bread')
  assert.deepEqual((await board.web<Draft[]>('GET', '/api/drafts')).map((draft) => draft.id), [kept])
  await settle()
  assert.equal((await board.webRaw('GET', page.url)).status, 200)
  await board.web('DELETE', `/api/drafts/${kept}?version=1&writer=${uuid()}&seq=1`)
  await waitFor('no file', () => readdirSync(join(board.home, 'media')).length === 0)
  assert.equal((await board.webRaw('GET', page.url)).status, 404)
})

test('agents, messages, notifications and the board state show nothing of a draft', async (t) => {
  const marker = 'zebracake'
  const board = await Board.create(t)
  await board.registerChat()
  const file = await board.upload(`${marker}.txt`, marker)
  const id = uuid()
  const all = { title: marker, description: marker, tags: [marker], tagInput: marker, parentKey: marker, mediaIds: [file.id] }
  assert.equal((await put(board, id, all)).status, 200)
  const { key } = await board.createTicket('Bread', { status: 'backlog' })
  const cwd = join(board.home, 'work/demo')
  for (const args of [['list'], ['list', '--json'], ['show', key], ['search', marker], ['tags']]) {
    const { code, stdout, stderr } = await runCli(board.home, args, { cwd, thread: 'agent-1' })
    assert.equal(code, 0, stderr)
    assert.doesNotMatch(stdout + stderr, new RegExp(marker, 'i'), args.join(' '))
  }
  for (const [method, path] of [
    ['GET', '/agent/drafts'],
    ['GET', `/agent/drafts/${id}`],
    ['PUT', `/agent/drafts/${id}`],
    ['DELETE', `/agent/drafts/${id}`],
    ['GET', '/api/drafts'],
  ] as const)
    assert.equal((await board.agentRaw('agent-1', method, path)).status, 404, path)
  for (const [path, fields] of [
    ['/agent/tickets', { title: 'x' }],
    [`/agent/tickets/${key}/comments`, { body: 'x' }],
    ['/agent/questions', { question: 'x', options: ['a', 'b'] }],
  ] as const) {
    const response = await board.agentRaw('agent-1', 'POST', path, { ...fields, mediaIds: [file.id] })
    assert.equal(response.status, 400, path)
  }
  // The agent route ignores the field.
  const other = await board.agent<{ key: string }>('agent-1', 'POST', '/agent/tickets', { title: 'x', draft: { id, version: 1 } })
  assert.ok(other.key)
  assert.equal((await board.web<Draft[]>('GET', '/api/drafts')).length, 1)
  assert.doesNotMatch(JSON.stringify(await board.state()), new RegExp(marker, 'i'))
  await settle()
  assert.deepEqual(await board.notifications(), [])
  assert.deepEqual(board.t3.messages(CHAT), [])
})

test('the web listeners refuse a draft request without the header, of another origin and without a login', async (t) => {
  const publicUrl = 'https://my-mac.example.ts.net:8443'
  const board = await Board.create(t, { config: { publicUrl, allowedLogins: ['you@example.com'] } })
  const path = `/api/drafts/${uuid()}`
  const request = { title: 'Bread' }
  assert.equal((await put(board, path.split('/')[3]!, request, { 'X-Kanban': '' })).status, 403)
  assert.equal((await put(board, path.split('/')[3]!, request, { Origin: 'https://evil.example' })).status, 403)
  assert.equal((await board.webRaw('DELETE', `${path}?version=1&writer=${uuid()}&seq=1`, {}, { 'X-Kanban': '' })).status, 403)
  assert.equal((await board.webRaw('GET', '/api/drafts', undefined, { Origin: 'https://evil.example' })).status, 403)
  const tailnet = (method: string, target: string, login: Record<string, string>) =>
    send(
      {
        host: '127.0.0.1',
        port: board.tailnetPort,
        method,
        path: target,
        headers: { Host: new URL(publicUrl).host, Origin: publicUrl, 'X-Kanban': '1', 'Content-Type': 'application/json', ...login },
      },
      method === 'GET' ? undefined : JSON.stringify(body(request)),
    )
  const login = { 'Tailscale-User-Login': 'you@example.com' }
  for (const [method, target] of [['GET', '/api/drafts'], ['GET', path], ['PUT', path], ['DELETE', `${path}?version=1&writer=${uuid()}&seq=1`]] as const) {
    assert.equal((await tailnet(method, target, {})).status, 403, `${method} without a login`)
    assert.equal((await tailnet(method, target, { 'Tailscale-User-Login': 'other@example.com' })).status, 403)
  }
  assert.equal((await tailnet('PUT', path, login)).status, 200)
  assert.equal((await tailnet('GET', path, login)).status, 200)
})

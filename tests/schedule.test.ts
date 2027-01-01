import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket, restoreTicket } from '../src/server/archive.ts'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { startDue } from '../src/server/schedule.ts'
import {
  boardState,
  claimTicket,
  createTicket,
  deleteTicket,
  editTicket,
  getTicket,
  listScheduled,
  moveTicket,
  type NewTicket,
} from '../src/server/tickets.ts'
import { hasOffset, localTime, parseTime } from '../src/shared/time.ts'
import type { ChangeEvent, TicketDetail, TicketSummary } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, CHAT, DEMO, errorOf, temporaryFolder } from './harness.ts'

const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }
const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }
/** The routes refuse a time in the past, so the dates move with the clock. */
const YEAR = new Date().getUTCFullYear() + 2
const AT = `${YEAR}-01-04T00:00:00.000Z`
const INSTANT = '2030-01-04T00:00:00.000Z'
const FAR = new Date('2099-01-01')

async function openApp(t: TestContext) {
  const home = temporaryFolder(t, async () => db.close())
  const db = await openDatabase(home)
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const app = { home, config: loadConfig(home).config, db, log: () => {} } as unknown as App
  const create = (title: string, fields: Partial<NewTicket> = {}, actor = HUMAN) => {
    const status = fields.startAt ? ('backlog' as const) : ('todo' as const)
    const base = { clientId: null, projectId: 'demo', description: '', status, tags: [], mediaIds: [], claim: false }
    return createTicket(app, actor, { ...base, title, ...fields }).key
  }
  const ticket = (key: string) => getTicket(app, HUMAN, key)
  /** The tickets of each message that the chat would get. */
  const messages = () =>
    app.db
      .all<{ keys: string; is_start: number }>(
        `SELECT news = 'starts' AS is_start, group_concat('DEMO-' || number, ' ') AS keys
         FROM (SELECT * FROM message_items JOIN tickets ON tickets.id = ticket_id ORDER BY message_items.id)
         JOIN messages ON messages.id = message_id WHERE state <> 'cancelled' GROUP BY message_id ORDER BY message_id`,
      )
      .map(({ keys, is_start }) => [is_start, keys])
  const startAt2099 = () => {
    startDue(app, FAR)
    return app.db.all<{ key: string }>("SELECT 'DEMO-' || number AS key FROM starts JOIN tickets ON id = ticket_id ORDER BY id").map(({ key }) => key)
  }
  return { app, create, ticket, messages, startAt2099 }
}

/** In another time zone. The commands and servers that start in it have the same one. */
async function inZone<T>(zone: string, work: () => T | Promise<T>): Promise<T> {
  const before = process.env.TZ
  process.env.TZ = zone
  try {
    return await work()
  } finally {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  }
}

test('the update of a database of version 3 keeps all rows, and the database guards the start time', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 3))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const statuses = ['backlog', 'todo', 'in_progress', 'review', 'done']
  let id = 0
  for (const archivedAt of [null, `${YEAR - 1}-01-01T00:00:00.000Z`]) {
    for (const status of statuses) {
      for (const isChild of [false, true]) {
        id++
        old.run(
          `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at,
             status_changed_at, archived_at, parent_id) VALUES (?, 'demo', ?, ?, ?, ?, 'human', '', '', '', ?, ?)`,
          id, id, `Ticket ${id}`, status, id, archivedAt, isChild ? id - 1 : null,
        )
      }
    }
  }
  old.run("INSERT INTO messages (project_id, kind, ref, state, next_try_at, created_at, updated_at) VALUES ('demo', 'board', 'kb-1', 'sent', '', '', '')")
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (1, 3)')
  const tables = ['projects', 'tickets', 'messages', 'message_items']
  const rows = (db: typeof old) => tables.map((table) => db.all<object>(`SELECT * FROM ${table}`).map((row) => ({ ...row })))
  const before = rows(old)
  old.close()

  const db = await openDatabase(home)
  const [projects, tickets, messages, items] = rows(db) as Record<string, unknown>[][]
  assert.equal(tickets!.length, 20)
  assert.ok(tickets!.every(({ start_at: startAt }) => startAt === null))
  assert.ok(projects!.every((row) => row.dispatcher_thread_id === null && row.last_opened_at === null))
  assert.ok(messages!.every((row) => row.news === 'tickets' && row.body === null && row.from_dispatcher === 0))
  assert.ok(tickets!.every(({ priority }) => priority === 'medium'))
  assert.ok(items!.every(({ is_change: isChange }) => isChange === 0))
  assert.ok(tickets!.every(({ standing_id: id, standing_version: version }) => id === null && version === null))
  assert.ok(tickets!.every(({ draft_id: draft }) => draft === null))
  assert.ok([...tickets!, ...messages!].every(({ sub_project_id: id }) => id === null))
  assert.ok(messages!.every(({ receiver_sub_project_id: id }) => id === null))
  assert.ok(messages!.every((row) => row.waiter_id === null && row.has_sign_in_rule === 0))
  assert.ok(items!.every((row) => row.is_moved === 0 && row.is_obsolete === 0))
  const without = (key: string, list: Record<string, unknown>[]) => list.map(({ [key]: _, ...row }) => row)
  const oldTickets = ['priority', 'start_at', 'standing_id', 'standing_version', 'draft_id', 'sub_project_id'].reduce((list, key) => without(key, list), tickets!)
  assert.deepEqual(
    [
      without('last_opened_at', without('dispatcher_thread_id', projects!)),
      oldTickets,
      ['news', 'body', 'from_dispatcher', 'sub_project_id', 'receiver_sub_project_id', 'waiter_id', 'has_sign_in_rule'].reduce((list, key) => without(key, list), messages!),
      ['is_change', 'is_moved', 'is_obsolete'].reduce((list, key) => without(key, list), items!),
    ],
    before,
  )
  assert.match(readdirSync(join(home, 'backups')).join(), /^kanban-v3-[^,]+\.db$/)
  assert.deepEqual({ ...db.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])

  const allowed = tickets!.filter(({ id }) => {
    try {
      db.run('UPDATE tickets SET start_at = ? WHERE id = ?', AT, id as number)
      return true
    } catch (error) {
      assert.match(String(error), /CHECK constraint failed/)
      return false
    }
  })
  assert.deepEqual(allowed.map(({ status, archived_at: at }) => [status, at]), [['backlog', null], ['backlog', null]])
  assert.throws(() => db.run("UPDATE tickets SET status = 'todo' WHERE id = 1"), /CHECK constraint failed/)
  assert.throws(() => db.run("UPDATE tickets SET archived_at = '' WHERE id = 1"), /CHECK constraint failed/)
  db.close()
})

test('the start: not one millisecond early, in the order of the times, all in one message, once', async (t) => {
  const { app, create, ticket, messages } = await openApp(t)
  create('Already in Todo', {}, AGENT)
  const late = create('Second', { startAt: `${YEAR}-01-04T00:00:00.000Z` })
  const early = create('First', { startAt: `${YEAR}-01-03T00:00:00.000Z` }, AGENT)
  const same = create('Third', { startAt: `${YEAR}-01-04T00:00:00.000Z` })
  const later = create('Later', { startAt: `${YEAR}-01-04T00:00:00.001Z` })
  startDue(app, new Date(`${YEAR}-01-02T23:59:59.999Z`))
  assert.equal(ticket(early).status, 'backlog')
  assert.deepEqual(messages(), [])

  const events: ChangeEvent[] = []
  app.db.onChange = (event) => events.push(event)
  startDue(app, new Date(AT))
  assert.deepEqual([late, early, same, later].map((key) => ticket(key).status), ['todo', 'todo', 'todo', 'backlog'])
  assert.deepEqual([late, early, same, later].map((key) => ticket(key).startAt), [null, null, null, `${YEAR}-01-04T00:00:00.001Z`])
  assert.deepEqual(messages(), [[1, `${early} ${late} ${same}`]])
  const { tickets, projects } = boardState(app, HUMAN)
  const todo = tickets.filter(({ status }) => status === 'todo').sort((a, b) => a.position - b.position)
  assert.deepEqual(todo.map(({ key }) => key), ['DEMO-1', early, late, same])
  assert.deepEqual([projects[0]!.counts.backlog, projects[0]!.counts.todo], [1, 4])
  assert.equal(events.length, 1)
  assert.deepEqual([...events[0]!.ticketKeys!].sort(), [late, early, same])
  assert.ok(events[0]!.topics.includes('projects'))

  startDue(app, new Date(AT))
  assert.equal(events.length, 1)
  assert.deepEqual(messages(), [[1, `${early} ${late} ${same}`]])
})

test('a message has at most 20 started tickets', async (t) => {
  const { app, create, messages } = await openApp(t)
  for (let index = 0; index < 21; index++) create(`Ticket ${index}`, { startAt: AT })
  startDue(app, new Date(AT))
  assert.deepEqual(messages().map(([, keys]) => String(keys).split(' ').length), [20, 1])
})

test('what removes a start time: only what still has one starts', async (t) => {
  const cases: [string, (app: App, key: string) => unknown, boolean][] = [
    ['a move of the user', (app, key) => moveTicket(app, HUMAN, key, { status: 'review' }), false],
    ['a move of an agent', (app, key) => moveTicket(app, AGENT, key, { status: 'todo' }), false],
    ['a claim', (app, key) => claimTicket(app, AGENT, key, false), false],
    ['the archive', (app, key) => archiveTicket(app, HUMAN, key), false],
    ['the archive and a restore', (app, key) => (archiveTicket(app, HUMAN, key), restoreTicket(app, HUMAN, key)), false],
    ['a delete', (app, key) => deleteTicket(app, HUMAN, key, { force: false, subtickets: [] }), false],
    ['none', (app, key) => editTicket(app, HUMAN, key, { startAt: null }), false],
    ['back to Backlog', (app, key) => {
      moveTicket(app, HUMAN, key, { status: 'review' })
      moveTicket(app, HUMAN, key, { status: 'backlog' })
    }, false],
    ['a new order in Backlog', (app, key) => moveTicket(app, HUMAN, key, { status: 'backlog', before: 'DEMO-1' }), true],
    ['a new time', (app, key) => editTicket(app, AGENT, key, { startAt: `${YEAR + 1}-01-01T00:00:00.000Z` }), true],
  ]
  for (const [name, change, starts] of cases) {
    await t.test(name, async (t) => {
      const { app, create, startAt2099 } = await openApp(t)
      create('Neighbor', { status: 'backlog' })
      const key = create('Scheduled', { startAt: AT })
      change(app, key)
      startDue(app, new Date(`${YEAR}-06-01`))
      assert.equal(app.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM starts')!.count, name === 'a new order in Backlog' ? 1 : 0)
      assert.deepEqual(startAt2099(), starts ? [key] : [])
    })
  }
})

test('sub-tickets have their own time, and share the archive and the delete of the parent', async (t) => {
  const { app, create, ticket, messages, startAt2099 } = await openApp(t)
  const parent = create('Parent', { startAt: AT })
  const child = create('Child', { startAt: `${YEAR}-02-01T00:00:00.000Z`, parentKey: parent })
  const free = create('No time', { status: 'backlog', parentKey: parent })
  startDue(app, new Date(AT))
  assert.deepEqual([parent, child, free].map((key) => ticket(key).status), ['todo', 'backlog', 'backlog'])
  moveTicket(app, HUMAN, parent, { status: 'done' })
  startDue(app, new Date(`${YEAR}-02-01`))
  assert.deepEqual([parent, child, free].map((key) => ticket(key).status), ['done', 'todo', 'backlog'])
  assert.deepEqual(messages().at(-1), [1, child])

  const archived = create('Archived', { startAt: `${YEAR + 10}-01-01T00:00:00.000Z` })
  const inArchive = create('Archived child', { startAt: `${YEAR + 10}-01-01T00:00:00.000Z`, parentKey: archived })
  archiveTicket(app, HUMAN, archived)
  assert.deepEqual([archived, inArchive].map((key) => ticket(key).startAt), [null, null])
  restoreTicket(app, HUMAN, archived)
  assert.deepEqual([archived, inArchive].map((key) => ticket(key).startAt), [null, null])
  const deleted = create('Deleted', { startAt: `${YEAR + 10}-01-01T00:00:00.000Z` })
  create('Deleted child', { startAt: `${YEAR + 10}-01-01T00:00:00.000Z`, parentKey: deleted })
  deleteTicket(app, HUMAN, deleted, { force: false, subtickets: 'all' })
  assert.deepEqual(startAt2099(), [child])
})

test('an end of the start removes its row: move, claim, archive, delete, but not a new order in Todo', async (t) => {
  const { app, create, ticket } = await openApp(t)
  const keys = ['Move', 'Claim', 'Archive', 'Delete', 'Order'].map((title) => create(title, { startAt: AT }))
  startDue(app, new Date(AT))
  const [move, claim, archive, remove, order] = keys as [string, string, string, string, string]
  moveTicket(app, AGENT, move, { status: 'backlog' })
  claimTicket(app, AGENT, claim, false)
  archiveTicket(app, HUMAN, archive)
  deleteTicket(app, HUMAN, remove, { force: false, subtickets: [] })
  moveTicket(app, HUMAN, order, { status: 'todo', before: null })
  const rows = app.db.all<{ title: string }>('SELECT title FROM starts JOIN tickets ON id = ticket_id')
  assert.deepEqual(rows.map(({ title }) => title), ['Order'])
  assert.equal(ticket(move).startAt, null)

  // A new move of the user is an ordinary message.
  moveTicket(app, HUMAN, move, { status: 'todo' })
  const message = app.db.get<{ news: string }>('SELECT news FROM messages ORDER BY id DESC')
  assert.equal(message!.news, 'tickets')
})

test('create and edit on both routes', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  const create = (fields: object) =>
    board.webRaw('POST', '/api/tickets', { clientId: crypto.randomUUID(), projectId: DEMO, title: 'Web', ...fields })
  const agentCreate = (fields: object) => board.agentRaw('agent-1', 'POST', '/agent/tickets', { title: 'Agent', ...fields })
  const edit = (key: string, fields: object) => board.webRaw('PATCH', `/api/tickets/${key}`, fields)
  const agentEdit = (key: string, fields: object) => board.agentRaw('agent-1', 'PATCH', `/agent/tickets/${key}`, fields)
  const FORMAT = '"startAt" must be a date and time with an offset, for example 2030-01-04T01:00:00+01:00'
  const PAST = 'The start time is in the past'
  const wrong: [object, string][] = [
    [{ startAt: '2030-01-04T01:00' }, FORMAT],
    [{ startAt: '2030-02-30T01:00Z' }, FORMAT],
    [{ startAt: 'tomorrow' }, FORMAT],
    [{ startAt: 5 }, '"startAt" must be a text'],
    [{ startAt: '2020-01-04T01:00Z' }, PAST],
  ]
  for (const send of [create, agentCreate]) {
    for (const [fields, message] of [
      ...wrong,
      [{ startAt: AT, status: 'todo' }, 'A ticket with a start time must be in Backlog until then'],
    ] as [object, string][]) {
      const response = await send(fields)
      assert.deepEqual([response.status, errorOf(response).code, errorOf(response).message], [400, 'bad_request', message])
    }
  }
  const claimed = await agentCreate({ startAt: AT, claim: true })
  assert.deepEqual([claimed.status, errorOf(claimed).message], [400, 'A ticket with a start time cannot be claimed now'])

  const read = async (response: Promise<{ body: Buffer }>) => JSON.parse((await response).body.toString()) as TicketDetail
  for (const send of [create, agentCreate]) {
    const ticket = await read(send({ startAt: `${YEAR}-01-04T01:00+01:00` }))
    assert.deepEqual([ticket.status, ticket.startAt, ticket.lateSince], ['backlog', AT, null])
    assert.equal((await read(send({}))).status, 'todo')
    assert.equal((await read(send({ startAt: AT, status: 'backlog' }))).status, 'backlog')
  }

  const [scheduled, inTodo] = ['DEMO-1', 'DEMO-2']
  for (const send of [edit, agentEdit]) {
    for (const [fields, message] of wrong) {
      const response = await send(scheduled!, { title: 'Not saved', ...fields })
      assert.deepEqual([response.status, errorOf(response).message], [400, message])
    }
    const refused = await send(inTodo!, { title: 'Not saved', startAt: AT })
    assert.equal(refused.status, 409)
    assert.equal(errorOf(refused).message, `${inTodo} is in Todo. Only a ticket in Backlog can have a start time.`)
    assert.equal((await send(inTodo!, { startAt: null })).status, 200)
    assert.equal((await read(send(scheduled!, { startAt: null }))).startAt, null)
    assert.equal((await read(send(scheduled!, { startAt: `${YEAR + 1}-01-01T00:00Z` }))).startAt, `${YEAR + 1}-01-01T00:00:00.000Z`)
  }
  assert.deepEqual([(await board.ticket(scheduled!)).title, (await board.ticket(inTodo!)).title], ['Web', 'Web'])
  await board.web('POST', `/api/tickets/DEMO-3/archive`)
  const archived = await edit('DEMO-3', { startAt: `${YEAR + 1}-01-01T00:00Z` })
  assert.deepEqual([archived.status, errorOf(archived).message], [409, 'DEMO-3 is archived. Restore it first.'])

  for (const query of ['parent=DEMO-1', 'archived=1', 'status=backlog']) {
    const response = await board.agentRaw('agent-1', 'GET', `/agent/tickets?scheduled=1&${query}`)
    assert.deepEqual([response.status, errorOf(response).message], [400, 'Use scheduled without parent, archived and status'])
  }
  const listed = await board.agent<TicketSummary[]>('agent-1', 'GET', '/agent/tickets?scheduled=1&limit=2')
  assert.deepEqual(listed.map(({ startAt }) => startAt), [AT, AT])
})

test('after its time has passed, the same value is no change, and a repeated create gives the same ticket', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(AT) - 1000 })
  const { app, create, ticket } = await openApp(t)
  const clientId = crypto.randomUUID()
  const key = create('Once', { startAt: AT, clientId })
  const { updatedAt } = ticket(key)
  t.mock.timers.setTime(Date.parse(AT) + 1000)
  assert.equal(create('Once', { startAt: AT, clientId }), key)
  assert.equal(editTicket(app, HUMAN, key, { startAt: AT }).updatedAt, updatedAt)
  assert.equal(editTicket(app, HUMAN, key, { startAt: AT, title: 'New title' }).title, 'New title')
  assert.throws(() => editTicket(app, HUMAN, key, { startAt: `${YEAR}-01-03T23:00:00.000Z`, title: 'No' }), /in the past/)
  assert.equal(ticket(key).title, 'New title')
})

test('no new start time while it is not known whether the last message arrived', async (t) => {
  const { app, create, ticket, messages } = await openApp(t)
  const key = create('Unclear')
  for (const state of ['sending', 'uncertain']) {
    app.db.run('UPDATE messages SET state = ?, attempt_at = ?', state, new Date().toISOString())
    if (ticket(key).status !== 'backlog') moveTicket(app, HUMAN, key, { status: 'backlog' })
    assert.throws(
      () => editTicket(app, HUMAN, key, { startAt: AT, title: 'No' }),
      (error: { code: string; message: string; hint: string }) => {
        assert.equal(error.code, 'conflict')
        assert.equal(error.message, `It is not known yet whether the last message about ${key} arrived`)
        assert.equal(error.hint, 'Decide on the board, then set the time again.')
        return true
      },
    )
  }
  assert.equal(ticket(key).title, 'Unclear')
  app.db.run("UPDATE messages SET state = 'sent'")
  editTicket(app, HUMAN, key, { startAt: AT })
  startDue(app, new Date(AT))
  assert.deepEqual(messages(), [[0, key], [1, key]])
})

test('the list of scheduled tickets has sub-tickets, tags and a limit', async (t) => {
  const { app, create } = await openApp(t)
  const last = create('Last', { startAt: `${YEAR + 2}-01-01T00:00:00.000Z`, tags: ['x'] })
  create('No time', { status: 'backlog', tags: ['x'] })
  const child = create('Child', { startAt: `${YEAR}-01-01T00:00:00.000Z`, parentKey: last })
  const middle = create('Middle', { startAt: `${YEAR + 1}-01-01T00:00:00.000Z`, tags: ['x'] })
  const keys = (tags: string[], limit = 10, projectId: string | null = 'demo') =>
    listScheduled(app, HUMAN, { projectId, priorities: null, tags, limit }).map(({ key }) => key)
  assert.deepEqual(keys([]), [child, middle, last])
  assert.deepEqual(keys(['X']), [middle, last])
  assert.deepEqual(keys([], 1), [child])
  assert.deepEqual(keys([], 10, null), [child, middle, last])
  assert.deepEqual(keys([], 10, 'other'), [])
})

const instant = (text: string) => parseTime(text)?.toISOString() ?? null

test('times with an offset, and texts that are no time', () => {
  assert.equal(instant('2030-01-04T01:00+01:00'), INSTANT)
  assert.equal(instant('2030-01-04T01:00:30.250+01:00'), '2030-01-04T00:00:30.250Z')
  assert.equal(instant('2030-01-04 00:00Z'), INSTANT)
  assert.equal(instant('2030-01-03T18:30-05:30'), INSTANT)
  assert.equal(instant('2032-02-29T00:00Z'), '2032-02-29T00:00:00.000Z')
  assert.equal(instant('0050-01-01T00:00Z'), '0050-01-01T00:00:00.000Z')
  const broken = [
    '', '2030-01-04', '2030-02-30T01:00Z', '2030-02-30T01:00', '2031-02-29T00:00Z', '2030-01-04T24:00Z', '2030-01-04T01:60',
    '2030-01-04T01:00+24:00', '2030-01-04T01:00+01', '2030-01-04T01:00:00.5Z', '2030-13-01T00:00Z', '2030-00-01T00:00Z',
    '2030-01-04  01:00', '2030-01-04T01:00 Z', ' 2030-01-04T01:00', '02030-01-04T01:00', '-2030-01-04T01:00', '30-01-04T01:00',
    '2030-1-4T01:00', '9999-12-31T23:59-01:00', '0000-01-01T00:00+01:00', '2030-01-04T01:00\n', 'tomorrow', '1893456000000',
  ]
  for (const text of broken) assert.equal(instant(text), null, JSON.stringify(text))
  for (const text of ['2030-01-04T01:00Z', '2030-01-04T01:00+01:00', '2030-01-04 01:00-05:30']) assert.ok(hasOffset(text))
  for (const text of ['2030-01-04T01:00', '2030-01-04 01:00', '2030-01-04']) assert.ok(!hasOffset(text), text)
})

test('local times in three zones, with skipped and double hours', async () => {
  const zones: [string, Record<string, string | null>][] = [
    ['UTC', { '2030-01-04T09:00': '2030-01-04T09:00:00.000Z', '2030-03-31T02:30': '2030-03-31T02:30:00.000Z' }],
    ['Europe/Berlin', {
      '2030-01-04T09:00': '2030-01-04T08:00:00.000Z',
      '2030-07-04 09:00': '2030-07-04T07:00:00.000Z',
      '2030-03-31T01:59': '2030-03-31T00:59:00.000Z',
      '2030-03-31T02:00': null,
      '2030-03-31T02:30': null,
      '2030-03-31T03:00': '2030-03-31T01:00:00.000Z',
      // It occurs twice, and the first one counts.
      '2030-10-27T02:30': '2030-10-27T00:30:00.000Z',
      '2030-10-27T02:30+01:00': '2030-10-27T01:30:00.000Z',
    }],
    ['America/New_York', {
      '2030-01-04T09:00': '2030-01-04T14:00:00.000Z',
      '2030-07-04T09:00': '2030-07-04T13:00:00.000Z',
      '2030-03-10T02:30': null,
      '2030-11-03T01:30': '2030-11-03T05:30:00.000Z',
    }],
  ]
  for (const [zone, times] of zones) {
    await inZone(zone, () => {
      for (const [text, expected] of Object.entries(times)) assert.equal(instant(text), expected, `${zone} ${text}`)
      for (let hour = 0; hour < 366 * 24; hour += 0.5) {
        const time = new Date(Date.UTC(2030, 0, 1) + hour * 3_600_000)
        assert.equal(parseTime(localTime(time))!.getTime(), time.getTime(), localTime(time))
      }
    })
  }
  await inZone('Europe/Berlin', () => {
    assert.equal(localTime(new Date(INSTANT)), '2030-01-04T01:00+01:00')
    assert.equal(localTime(new Date('2030-07-04T07:00:05.900Z')), '2030-07-04T09:00:05+02:00')
  })
  await inZone('America/New_York', () => assert.equal(localTime(new Date(INSTANT)), '2030-01-03T19:00-05:00'))
})

test('the command: local times, lists and texts', async (t) => {
  await inZone('Europe/Berlin', async () => {
    const board = await Board.create(t, { timing: LONG_QUIET })
    await board.registerChat()
    const run = (...args: string[]) => runCli(board.home, args, { thread: CHAT })
    const text = async (...args: string[]) => {
      const { code, stdout, stderr } = await run(...args)
      assert.equal(code, 0, stderr)
      return stdout.trimEnd()
    }
    const summer = `DEMO-1  backlog  Summer  #x  starts ${YEAR}-07-01T09:00+02:00`
    assert.equal(await text('create', 'Summer', '--start-at', `${YEAR}-07-01T09:00`, '--tag', 'x'), summer)
    assert.equal((await board.ticket('DEMO-1')).startAt, `${YEAR}-07-01T07:00:00.000Z`)
    const winter = `DEMO-2  backlog  Winter  starts ${YEAR}-01-04T01:00+01:00  (sub-ticket of DEMO-1)`
    assert.equal(await text('create', 'Winter', '--start-at', `${YEAR}-01-04 00:00Z`, '--parent', 'DEMO-1', '--status', 'backlog'), winter)
    await text('create', 'Garden', '--project', 'GP', '--start-at', `${YEAR - 1}-01-04T01:00`)
    await text('create', 'Plain')
    assert.equal(await text('list', '--scheduled'), `${winter}\n${summer}  0/1 sub-tickets done`)
    assert.equal((await text('list', '--scheduled', '--all')).split('\n')[0], `GP-1  backlog  Garden  starts ${YEAR - 1}-01-04T01:00+01:00`)
    assert.equal(await text('list', '--scheduled', '--tag', 'x', '--limit', '1'), `${summer}  0/1 sub-tickets done`)
    const shown = await text('show', 'DEMO-1')
    assert.ok(shown.startsWith(`${summer}  0/1 sub-tickets done\n`), shown)
    assert.ok(shown.includes(`\nSub-tickets:\n  DEMO-2  backlog  Winter  starts ${YEAR}-01-04T01:00+01:00`), shown)

    assert.ok((await text('edit', 'DEMO-1', '--start-at', `${YEAR}-07-02T09:00`)).includes(`starts ${YEAR}-07-02T09:00+02:00`))
    assert.doesNotMatch(await text('edit', 'DEMO-1', '--start-at', 'NONE'), /starts/)
    const json = JSON.parse(await text('show', 'DEMO-2', '--json')) as TicketDetail
    assert.deepEqual([json.startAt, json.lateSince], [AT, null])

    const database = new DatabaseSync(join(board.home, 'kanban.db'))
    database
      .prepare("INSERT INTO starts (ticket_id, due_at, decided, late_at) SELECT id, ?, 1, ? FROM tickets WHERE title = 'Plain'")
      .run('2026-01-04T00:00:00.000Z', '2026-01-05T00:00:00.000Z')
    database.close()
    assert.match(await text('show', 'DEMO-3'), /^DEMO-3  todo  Plain  not started since 2026-01-04T01:00\+01:00\n/)
    const late = JSON.parse(await text('show', 'DEMO-3', '--json')) as TicketDetail
    assert.deepEqual([late.startAt, late.lateSince], [null, '2026-01-04T00:00:00.000Z'])
  })
})

test('wrong usage of the command ends with 2 before an upload', async (t) => {
  await inZone('Europe/Berlin', async () => {
    const board = await Board.create(t)
    const file = join(board.home, 'log.txt')
    writeFileSync(file, 'content')
    await board.createTicket('Scheduled', { startAt: AT })
    const create = (...args: string[]) => ['create', 'x', '--attach', file, ...args]
    const NOT_A_TIME = '" is not a date and time\nUse for example 2030-01-04T01:00, in the local time of this Mac, or add an ' +
      'offset such as +01:00 or Z. A time that the clock change skips does not exist.\n'
    const COMBINED = 'Error: Use --scheduled without --parent, --archived and --status\n'
    const cases: [string[], string][] = [
      [create('--start-at', 'tomorrow'), `Error: "tomorrow${NOT_A_TIME}`],
      [create('--start-at', '2030-03-31T02:30'), `Error: "2030-03-31T02:30${NOT_A_TIME}`],
      [create('--start-at', 'none'), `Error: "none${NOT_A_TIME}`],
      [create('--start-at', '2020-01-04T01:00'), 'Error: The start time is in the past\n'],
      [create('--start-at', `${YEAR}-01-04T01:00`, '--claim'), 'Error: A ticket with a start time cannot be claimed now\n'],
      [create('--start-at', `${YEAR}-01-04T01:00`, '--status', 'todo'), 'Error: A ticket with a start time must be in Backlog until then\n'],
      [['edit', 'DEMO-1', '--start-at', '2030-13-04T01:00'], `Error: "2030-13-04T01:00${NOT_A_TIME}`],
      [['edit', 'DEMO-1', '--start-at', '2020-01-04T01:00'], 'Error: The start time is in the past\n'],
      [['edit', 'DEMO-1'], 'Error: Add --title, --description, --priority, --parent, --sub-project or --start-at\n'],
      [['list', '--scheduled', '--parent', 'DEMO-1'], COMBINED],
      [['list', '--scheduled', '--archived'], COMBINED],
      [['list', '--scheduled', '--status', 'backlog'], COMBINED],
    ]
    await Promise.all(
      cases.map(async ([args, message]) => {
        const result = await runCli(board.home, args, { thread: 'agent-1' })
        assert.deepEqual([result.code, result.stderr, result.stdout], [2, message, ''], args.join(' '))
      }),
    )
    assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM media').count, 0)
    assert.equal((await board.ticket('DEMO-1')).startAt, AT)
    const help = await runCli(board.home, ['create', '--help'])
    assert.match(help.stdout, /\[--start-at WHEN\]/)
    assert.match(help.stdout, /\nWHEN is a date and time such as 2030-01-04T01:00\. Without an offset it is the local time of this Mac\.\n/)
  })
})

test('the instant stays when the time zone of the server changes', async (t) => {
  const board = await inZone('Europe/Berlin', async () => {
    const created = await Board.create(t)
    await runCli(created.home, ['create', 'Moves', '--project', 'DEMO', '--start-at', `${YEAR}-07-01T09:00`])
    await created.kill('SIGTERM')
    return created
  })
  await inZone('America/New_York', () => board.start())
  assert.equal((await board.ticket('DEMO-1')).startAt, `${YEAR}-07-01T07:00:00.000Z`)
})

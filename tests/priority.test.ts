import assert from 'node:assert/strict'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket } from '../src/server/archive.ts'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { boardMessage } from '../src/server/messages.ts'
import { boardState, createTicket, editTicket, getTicket, listTickets, moveTicket, type NewTicket } from '../src/server/tickets.ts'
import { compareTickets, rankOf } from '../src/shared/order.ts'
import { PRIORITIES, STATUSES, type Priority, type Status, type TicketDetail, type TicketSummary } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { minutesAgo } from './fake-agents.ts'
import { Board, CHAT, DEMO, errorOf, temporaryFolder } from './harness.ts'

const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }
const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }

async function openApp(t: TestContext) {
  const home = temporaryFolder(t, async () => db.close())
  const db = await openDatabase(home)
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const app = { home, config: loadConfig(home).config, db, log: () => {} } as unknown as App
  /** Titles are unique, so that the tests can name the tickets. */
  const keys = new Map<string, string>()
  const create = (title: string, priority?: Priority, status: Status = 'todo', fields: Partial<NewTicket> = {}) => {
    const base = { clientId: null, projectId: 'demo', description: '', tags: [], mediaIds: [], claim: false }
    const { key } = createTicket(app, HUMAN, { ...base, title, status, ...(priority ? { priority } : {}), ...fields })
    keys.set(title, key)
    return key
  }
  const keyOf = (title: string) => keys.get(title)!
  const move = (title: string, status: Status, before: string | null) =>
    moveTicket(app, HUMAN, keyOf(title), { status, before: before === null ? null : keyOf(before) })
  const setPriority = (title: string, priority: Priority) => editTicket(app, HUMAN, keyOf(title), { priority })
  const column = (status: Status = 'todo') => {
    const tickets = boardState(app, HUMAN).tickets.filter((ticket) => ticket.status === status)
    assert.deepEqual(tickets.toSorted(compareTickets), tickets)
    return tickets.map(({ title }) => title).join(' ')
  }
  return { app, create, keyOf, move, setPriority, column }
}

/** Todo has A and B urgent, C and D medium, E low. The creation order is another one. */
async function openGroups(t: TestContext) {
  const world = await openApp(t)
  for (const [title, priority] of [['E', 'low'], ['C', 'medium'], ['A', 'urgent'], ['D', 'medium'], ['B', 'urgent']] as const) {
    world.create(title, priority)
  }
  assert.equal(world.column(), 'A B C D E')
  return world
}

for (const version of [4, 5]) test(`the update of a database of version ${version}: all medium, the same order, and what waits goes out`, async (t) => {
  // The stall goes out after the other message, so its agent is quiet for long enough again since the start.
  const board = await Board.create(t, { timing: { agentQuietMs: 1 } })
  await board.kill()
  for (const name of readdirSync(board.home)) if (name.startsWith('kanban.db')) rmSync(join(board.home, name))
  const old = await openDatabase(board.home, MIGRATIONS.slice(0, version))
  old.run(
    `INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, next_number, updated_at)
     VALUES (?, 'Demo', '/tmp/demo', 'DEMO', ?, 100, '')`,
    DEMO,
    CHAT,
  )
  let id = 0
  const insert = (status: Status, position: number, archivedAt: string | null, parent: number | null) => {
    id++
    old.run(
      `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at,
         status_changed_at, archived_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, 'human', '', '', '2030-01-01T00:00:00.000Z', ?, ?)`,
      id, DEMO, id, `Ticket ${id}`, status, position, archivedAt, parent,
    )
    return id
  }
  for (const status of STATUSES) for (const position of [3, 1.5, 2]) insert(status, position, null, null)
  const parent = insert('review', 9, null, null)
  for (const status of ['done', 'todo', 'backlog'] as const) insert(status, 10 - id, null, parent)
  for (const position of [2, 1]) insert('done', position, '2030-01-01T00:00:00.000Z', null)
  old.run(
    `INSERT INTO messages (project_id, kind, ref, state, next_try_at, created_at, updated_at)
     VALUES (?, 'board', 'kb-1', 'pending', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '')`,
    DEMO,
  )
  // Tickets 4 to 6 are in Todo.
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (1, 5), (1, 6), (1, 4)')
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  if (version === 5) {
    const since = minutesAgo(23)
    const run = board.t3.agents.addRunning({ id: 'agent', parent: CHAT, title: 'Fix the login' }, since)
    old.run(
      `INSERT INTO messages (id, project_id, kind, is_stall, ref, state, next_try_at, created_at, updated_at)
       VALUES (2, ?, 'board', 1, 'kb-2', 'pending', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '')`,
      DEMO,
    )
    old.run(
      `INSERT INTO agent_stalls (message_id, thread_id, run_id, chat_id, title, kind, since, created_at)
       VALUES (2, 'agent', ?, ?, 'Fix the login', 'quiet', ?, ?)`,
      run,
      CHAT,
      since,
      minutesAgo(1),
    )
  }
  const rowsOf = (db: typeof old, table: string) =>
    db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`).map((row) => ({ ...row }))
  const saved = {
    tickets: rowsOf(old, 'tickets').map((row) => ({ ...row, priority: 'medium', standing_id: null, standing_version: null, draft_id: null, sub_project_id: null })),
    messages: rowsOf(old, 'messages').map(({ is_start: _, is_stall: isStall, ...row }) => ({ ...row, news: isStall ? 'stalls' : 'tickets', body: null, from_dispatcher: 0, sub_project_id: null, receiver_sub_project_id: null, waiter_id: null, has_sign_in_rule: 0 })),
    message_items: rowsOf(old, 'message_items').map((row) => ({ ...row, is_change: 0, is_moved: 0, is_obsolete: 0 })),
    agent_stalls: version === 5 ? rowsOf(old, 'agent_stalls') : [],
  }
  assert.equal(saved.messages.length, version - 3)
  const keys = (order: string) =>
    old.all<{ key: string }>(`SELECT 'DEMO-' || id AS key FROM tickets WHERE ${order}`).map(({ key }) => key)
  const byStatus = `CASE status ${STATUSES.map((status, index) => `WHEN '${status}' THEN ${index}`).join(' ')} END, position`
  const before = {
    board: keys('archived_at IS NULL ORDER BY status, position'),
    open: keys(`archived_at IS NULL AND parent_id IS NULL AND status <> 'done' ORDER BY ${byStatus}`),
    archived: keys(`archived_at IS NOT NULL ORDER BY ${byStatus}`),
    children: keys(`parent_id = ${parent} ORDER BY id`),
  }
  old.close()

  const updated = await openDatabase(board.home)
  for (const [table, rows] of Object.entries(saved)) assert.deepEqual(rowsOf(updated, table), rows, table)
  assert.deepEqual({ ...updated.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  assert.deepEqual(updated.all('PRAGMA foreign_key_check'), [])
  updated.close()
  assert.match(readdirSync(join(board.home, 'backups')).join(), new RegExp(`^kanban-v${version}-[^,]+\\.db$`))
  await board.start()
  const list = async (query: string) => {
    const tickets = await board.agent<TicketSummary[]>('agent-1', 'GET', `/agent/tickets?${query}`)
    assert.ok(tickets.every(({ priority }) => priority === 'medium'))
    return tickets.map(({ key }) => key)
  }
  const { tickets } = await board.state()
  assert.ok(tickets.every(({ priority }) => priority === 'medium'))
  const after = {
    board: tickets.map(({ key }) => key),
    open: await list(''),
    archived: await list('archived=1'),
    children: await list(`parent=DEMO-${parent}`),
  }
  assert.deepEqual(after, before)
  const [message, stall] = await board.messages(version - 3)
  assert.equal(
    message,
    `New on the kanban board of Demo.

Tickets in Todo:
- DEMO-5 Ticket 5
- DEMO-6 Ticket 6
- DEMO-4 Ticket 4

Read a ticket with \`${join(board.home, 'bin/kanban')} show <KEY>\`. The kanban board sent this message for the user.
Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.
Reference: kb-1`,
  )
  if (version === 5) assert.match(stall!, /^Agents without activity:\n- "Fix the login" shows no activity for 23 min\..+Reference: kb-2$/s)
})

test('the database guards the priority and has at most one item of each kind for a ticket in a message', async (t) => {
  const { app, create, keyOf } = await openApp(t)
  create('A')
  assert.throws(() => app.db.run("UPDATE tickets SET priority = 'asap'"), /CHECK constraint failed/)
  editTicket(app, HUMAN, keyOf('A'), { priority: 'urgent' })
  const insert = (isChange: number) =>
    app.db.run('INSERT INTO message_items (message_id, ticket_id, is_change) VALUES (1, 1, ?)', isChange)
  for (const isChange of [0, 1]) assert.throws(() => insert(isChange), /UNIQUE constraint failed/)
})

test('the same order in the state, the list, the agent route and the message', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  const created = ['low', 'urgent', 'medium', 'high', 'medium'] as const
  for (const status of STATUSES) {
    for (const [index, priority] of created.entries()) await board.createTicket(`${status} ${index}`, { status, priority })
  }
  // A queue has its oldest ticket first, and the other columns the newest one.
  const queue = [1, 3, 2, 4, 0]
  const stack = [1, 3, 4, 2, 0]
  const expected = {
    backlog: queue,
    todo: queue,
    in_progress: stack,
    review: stack,
    done: [4, 3, 2, 1, 0],
  }
  const titles = (statuses: readonly Status[]) =>
    statuses.flatMap((status) => expected[status].map((index) => `${status} ${index}`))
  const { tickets } = await board.state()
  for (const status of STATUSES) {
    const column = tickets.filter((ticket) => ticket.status === status)
    assert.deepEqual(column.map(({ title }) => title), titles([status]))
    assert.deepEqual(column.toReversed().sort(compareTickets), column)
  }
  const list = async (query: string) =>
    (await board.agent<TicketSummary[]>('agent-1', 'GET', `/agent/tickets?${query}`)).map(({ title }) => title)
  const listed = async (...args: string[]) => {
    const { stdout } = await runCli(board.home, ['list', '--project', 'DEMO', ...args])
    return stdout.trimEnd().split('\n').map((line) => /\w+ \d(?=$| {2})/.exec(line)![0])
  }
  const open = titles(['backlog', 'todo', 'in_progress', 'review'])
  assert.deepEqual(await list(''), open)
  assert.deepEqual(await listed(), open)
  assert.deepEqual(await listed('--status', 'done'), titles(['done']))

  await board.registerChat()
  const [message] = await board.messages(1)
  assert.ok(
    message!.startsWith(`Urgent: DEMO-7. Start it immediately and release it before the other work.

New on the kanban board of Demo.

Tickets in Todo:
- DEMO-7 todo 1 (urgent)
- DEMO-9 todo 3 (high)
- DEMO-8 todo 2
- DEMO-10 todo 4
- DEMO-6 todo 0 (low)

Read a ticket with `),
    message,
  )

  for (const { key } of tickets.filter(({ status }) => status === 'done' || status === 'review')) {
    await board.web('POST', `/api/tickets/${key}/archive`)
  }
  const archived = [4, 3, 2, 1, 0].flatMap((index) => `review ${index}`).concat(titles(['done']))
  assert.deepEqual(await list('archived=1'), archived)
  assert.deepEqual(await listed('--archived'), archived)
})

test('sub-tickets: by priority, then as they were created, and one in Done counts as medium', async (t) => {
  const { app, create, keyOf } = await openApp(t)
  const parentKey = create('Parent', 'low', 'backlog')
  const children: [string, Priority, Status][] = [
    ['a', 'low', 'backlog'], ['b', 'urgent', 'done'], ['c', 'high', 'backlog'], ['d', 'medium', 'review'], ['e', 'urgent', 'in_progress'],
  ]
  for (const [title, priority, status] of children) create(title, priority, status, { parentKey })
  const list = () => {
    const filter = { projectId: null, parentKey, statuses: null, priorities: null, tags: [], archived: false, limit: 10 }
    return listTickets(app, HUMAN, filter).map(({ title }) => title).join('')
  }
  const inDetail = () => getTicket(app, HUMAN, parentKey).subtickets.map(({ title }) => title).join('')
  assert.deepEqual([list(), inDetail()], ['ecbda', 'ecbda'])
  archiveTicket(app, HUMAN, parentKey)
  assert.deepEqual([list(), inDetail()], ['abcde', 'abcde'])
  assert.equal(keyOf('b'), 'DEMO-3')
})

test('the rank: the index in the list, and medium in Done', () => {
  assert.deepEqual(PRIORITIES.map((priority) => rankOf({ priority, status: 'todo' })), [0, 1, 2, 3])
  assert.deepEqual(PRIORITIES.map((priority) => rankOf({ priority, status: 'done' })), [2, 2, 2, 2])
})

test('a move stays in the group of its priority', async (t) => {
  const cases: [string, [string, string | null], string][] = [
    ['before a ticket of the same group', ['D', 'C'], 'A B D C E'],
    ['before one of a higher group', ['D', 'B'], 'A B D C E'],
    ['before one of a lower group', ['C', 'E'], 'A B D C E'],
    ['to the end', ['A', null], 'B A C D E'],
    ['before itself', ['C', 'C'], 'A B C D E'],
    ['the only one of its group before a higher one', ['E', 'A'], 'A B C D E'],
    ['from another column, before the same group', ['M', 'D'], 'A B C M D E'],
    ['from another column, before a higher group', ['M', 'A'], 'A B M C D E'],
    ['from another column, before a lower group', ['M', 'E'], 'A B C D M E'],
    ['from another column, to the end', ['M', null], 'A B C D M E'],
    ['into an empty group, before a lower one', ['H', 'D'], 'A B H C D E'],
    ['into an empty group, before a higher one', ['H', 'A'], 'A B H C D E'],
  ]
  for (const [name, [title, before], expected] of cases) {
    await t.test(name, async (t) => {
      const { create, move, column } = await openGroups(t)
      create('M', 'medium', 'review')
      create('H', 'high', 'review')
      const { priority } = move(title, 'todo', before)
      assert.equal(column(), expected)
      assert.equal(priority, { A: 'urgent', C: 'medium', D: 'medium', E: 'low', M: 'medium', H: 'high' }[title])
    })
  }
})

test('a move in Done has no groups', async (t) => {
  const { create, move, column } = await openApp(t)
  for (const [title, priority] of [['3', 'urgent'], ['2', 'low'], ['1', 'high']] as const) create(title, priority, 'done')
  create('x', 'urgent')
  assert.equal(column('done'), '1 2 3')
  assert.equal(move('x', 'done', '3').priority, 'urgent')
  assert.equal(column('done'), '1 2 x 3')
  move('3', 'done', '1')
  assert.equal(column('done'), '3 1 2 x')
})

test('many moves between the same neighbors of a group, with other groups between them', async (t) => {
  const { app, create, move, column } = await openGroups(t)
  create('F', 'medium')
  const gap = () => {
    const positions = app.db.all<{ position: number }>("SELECT position FROM tickets WHERE status = 'todo' ORDER BY position")
    return Math.min(...positions.slice(1).map(({ position }, index) => position - positions[index]!.position))
  }
  let smallest = Infinity
  let renumbered = false
  for (let round = 0; round < 30; round++) {
    move('F', 'todo', 'D')
    move('C', 'todo', 'F')
    move('F', 'todo', 'C')
    // The top of the group is directly behind an urgent ticket.
    move('D', 'todo', 'B')
    assert.equal(column(), 'A B D F C E')
    move('D', 'todo', null)
    assert.equal(column(), 'A B F C D E')
    if (gap() > smallest) renumbered = true
    smallest = Math.min(smallest, gap())
  }
  assert.ok(renumbered && smallest >= 1e-6)
})

test('a change of the priority and back restores the place', async (t) => {
  const { app, keyOf, setPriority, column } = await openGroups(t)
  const { position } = getTicket(app, HUMAN, keyOf('C'))
  setPriority('C', 'urgent')
  // C is older than A and B.
  assert.equal(column(), 'C A B D E')
  setPriority('C', 'low')
  assert.equal(column(), 'A B D E C')
  setPriority('C', 'high')
  assert.equal(column(), 'A B C D E')
  assert.equal(setPriority('C', 'medium').position, position)
  assert.equal(column(), 'A B C D E')
})

test('two tabs: the same neighbor, one with a new priority, and one that left', async (t) => {
  const { app, create, keyOf, move, setPriority, column } = await openGroups(t)
  create('F', 'medium')
  create('G', 'medium')
  move('F', 'todo', 'D')
  move('G', 'todo', 'D')
  assert.equal(column(), 'A B C F G D E')
  setPriority('D', 'urgent')
  move('G', 'todo', 'D')
  assert.equal(column(), 'A D B G C F E')
  setPriority('D', 'low')
  move('G', 'todo', 'D')
  assert.equal(column(), 'A B C F G E D')

  const gone = { code: 'conflict', message: `${keyOf('D')} is no longer in Todo. Load the board again.` }
  move('D', 'review', null)
  assert.throws(() => move('G', 'todo', 'D'), gone)
  move('D', 'todo', null)
  archiveTicket(app, HUMAN, keyOf('D'))
  assert.throws(() => move('G', 'todo', 'D'), gone)
  assert.equal(column(), 'A B C F G E')
})

test('the priority on both routes', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  const WRONG = 'The priority must be one of urgent, high, medium, low'
  const web = (method: string, path: string, body: object) => board.webRaw(method, `/api${path}`, body)
  const agent = (method: string, path: string, body: object) => board.agentRaw('agent-1', method, `/agent${path}`, body)
  let key = ''
  for (const send of [web, agent]) {
    const create = (fields: object) =>
      send('POST', '/tickets', { clientId: crypto.randomUUID(), projectId: DEMO, title: 'New', ...fields })
    const read = async (response: ReturnType<typeof send>) => JSON.parse((await response).body.toString()) as TicketDetail
    assert.equal((await read(create({}))).priority, 'medium')
    const ticket = await read(create({ priority: 'high' }))
    assert.equal(ticket.priority, 'high')
    key = ticket.key
    for (const priority of ['asap', 'Urgent', 1, '', null]) {
      for (const response of [await create({ priority }), await send('PATCH', `/tickets/${key}`, { title: 'No', priority })]) {
        assert.deepEqual([response.status, errorOf(response).message], [400, WRONG])
      }
    }
    assert.equal((await read(send('PATCH', `/tickets/${key}`, { priority: 'low' }))).priority, 'low')
    const renamed = await read(send('PATCH', `/tickets/${key}`, { title: 'Other' }))
    assert.equal(renamed.priority, 'low')
    const same = await read(send('PATCH', `/tickets/${key}`, { title: 'Other', priority: 'low' }))
    assert.equal(same.updatedAt, renamed.updatedAt)
    await board.web('POST', `/api/tickets/${key}/archive`)
    const archived = await send('PATCH', `/tickets/${key}`, { title: 'No', priority: 'high' })
    assert.deepEqual([archived.status, errorOf(archived).message], [409, `${key} is archived. Restore it first.`])
    assert.equal((await send('PATCH', `/tickets/${key}`, { title: 'Archived', priority: 'low' })).status, 200)
    const { title, priority } = await board.ticket(key)
    assert.deepEqual([title, priority], ['Archived', 'low'])
  }
  const response = await board.agentRaw('agent-1', 'GET', '/agent/tickets?priority=asap')
  assert.deepEqual([response.status, errorOf(response).message], [400, WRONG])
})

test('the command: create, edit, list and the printed line', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  const run = (...args: string[]) => runCli(board.home, args, { cwd: join(board.home, 'work/demo') })
  const text = async (...args: string[]) => {
    const { code, stdout, stderr } = await run(...args)
    assert.equal(code, 0, stderr)
    return stdout.trimEnd()
  }
  const startAt = `${new Date().getUTCFullYear() + 2}-01-04T01:00Z`
  assert.equal(await text('create', 'Fix the crash', '--priority', 'URGENT', '--tag', 'app'), 'DEMO-1  todo  urgent  Fix the crash  #app')
  assert.equal(await text('create', 'Plain', '--priority', 'medium'), 'DEMO-2  todo  Plain')
  assert.equal(await text('edit', 'DEMO-2', '--priority', 'High'), 'DEMO-2  todo  high  Plain')
  assert.equal(await text('create', 'Child', '--parent', 'DEMO-2', '--priority', 'low'), 'DEMO-3  todo  low  Child  (sub-ticket of DEMO-2)')
  await text('create', 'Other child', '--parent', 'DEMO-2')
  assert.match(await text('create', 'Later', '--start-at', startAt, '--priority', 'low'), /^DEMO-5 {2}backlog {2}low {2}Later {2}starts /)
  await text('create', 'Later too', '--start-at', startAt)
  await text('create', 'Archived', '--priority', 'low')
  await text('create', 'Also archived')
  for (const key of ['DEMO-7', 'DEMO-8']) await text('archive', key)

  const keys = async (...args: string[]) => (await text('list', ...args)).match(/^DEMO-\d+/gm)?.join(' ') ?? ''
  assert.equal(await keys('--priority', 'urgent'), 'DEMO-1')
  assert.equal(await keys('--priority', 'High', '--priority', 'urgent'), 'DEMO-1 DEMO-2')
  assert.equal(await keys('--priority', 'low', '--status', 'todo'), '')
  assert.equal(await keys('--parent', 'DEMO-2'), 'DEMO-4 DEMO-3')
  assert.equal(await keys('--parent', 'DEMO-2', '--priority', 'low'), 'DEMO-3')
  assert.equal(await keys('--archived', '--priority', 'low'), 'DEMO-7')
  assert.equal(await keys('--scheduled', '--priority', 'low'), 'DEMO-5')
  assert.equal(await keys('--scheduled'), 'DEMO-5 DEMO-6')

  const shown = await text('show', 'DEMO-2')
  assert.ok(shown.startsWith('DEMO-2  todo  high  Plain  0/2 sub-tickets done\n'), shown)
  assert.ok(shown.includes('\nSub-tickets:\n  DEMO-4  todo  Other child\n  DEMO-3  todo  low  Child'), shown)
  assert.equal(await text('claim', 'DEMO-1', '--thread', 'agent-1'), 'DEMO-1  in_progress  urgent  Fix the crash  #app')
  const priorities = async (...args: string[]) =>
    [JSON.parse(await text(...args, '--json'))].flat().map(({ priority }: TicketSummary) => priority)
  assert.deepEqual(await priorities('list'), ['medium', 'low', 'high', 'urgent'])
  assert.deepEqual(await priorities('show', 'DEMO-4'), ['medium'])

  for (const args of [['create', 'x'], ['edit', 'DEMO-1'], ['list']]) {
    const { code, stderr } = await run(...args, '--priority', 'asap')
    assert.deepEqual([code, stderr], [2, 'Error: "asap" is not a priority. Use one of urgent, high, medium, low.\n'])
  }
  assert.equal((await run('edit', 'DEMO-7', '--priority', 'high')).code, 3)
  assert.match((await run('edit', 'DEMO-1')).stderr, /--priority/)
})

test('the text of a message with both lists', () => {
  const release = { key: 'DEMO-2', title: 'Release' }
  const start = { at: '2030-01-04T01:00:00.000Z', messageNumber: 1 }
  const text = boardMessage(
    'kanban',
    'Demo',
    {
      urgent: [
        { key: 'DEMO-9', title: 'Move the login', parent: null, standing: null, status: 'in_progress' },
        { key: 'DEMO-8', title: 'Child', parent: release, standing: null, status: 'todo' },
      ],
      tickets: [
        { key: 'DEMO-12', title: 'Fix the crash', parent: release, standing: null, priority: 'urgent', start },
        { key: 'DEMO-14', title: 'New icon', parent: null, standing: null, priority: 'high' },
        { key: 'DEMO-13', title: 'Clean up', parent: null, standing: null, priority: 'medium' },
      ],
      comments: [],
    },
    'kb-1',
  )
  const [first, second, changed, tickets] = text.split('\n\n')
  assert.equal(first, 'Urgent: DEMO-9, DEMO-8, DEMO-12. Start them immediately and release them before the other work.')
  assert.equal(second, 'New on the kanban board of Demo.')
  assert.equal(
    changed,
    'The user made these tickets urgent:\n- DEMO-9 Move the login (in progress)\n- DEMO-8 Child (sub-ticket of DEMO-2 Release) (todo)',
  )
  assert.match(
    tickets!,
    /^Tickets in Todo:\n- DEMO-12 Fix the crash \(sub-ticket of DEMO-2 Release\) \(urgent\) \(start time .+\)\n- DEMO-14 New icon \(high\)\n- DEMO-13 Clean up$/,
  )
})

test('a change by an agent keeps the rules of the priority', async (t) => {
  const { app, create, keyOf } = await openApp(t)
  create('Old')
  archiveTicket(app, HUMAN, keyOf('Old'))
  assert.throws(() => editTicket(app, AGENT, keyOf('Old'), { priority: 'urgent' }), /is archived\. Restore it first\./)
})

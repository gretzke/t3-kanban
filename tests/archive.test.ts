import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { HUMAN, type App } from '../src/server/app.ts'
import { archiveDue, listArchive, restoreTicket, setSettings } from '../src/server/archive.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { boardState, createTicket, moveTicket, ticketByKey } from '../src/server/tickets.ts'
import type { ChangeEvent, LookupResult, Project, SearchHit, TicketDetail, TicketSummary } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, settle, temporaryFolder, waitFor } from './harness.ts'

const DAY = 24 * 3_600_000
const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }

/** The domain functions without a server, so that the test controls the clock. */
async function openApp(t: TestContext) {
  const home = temporaryFolder(t)
  const db = await openDatabase(home)
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const app = { home, config: loadConfig(home).config, db, log: () => {} } as unknown as App
  const done = (title: string) => {
    const fields = { description: '', status: 'done' as const, tags: [], mediaIds: [], claim: false }
    return createTicket(app, HUMAN, { clientId: null, projectId: 'demo', title, ...fields }).key
  }
  const doneAt = (key: string) =>
    db.get<{ time: string }>('SELECT done_at AS time FROM tickets WHERE id = ?', ticketByKey(app, key).id)!.time
  const setDoneAt = (key: string, time: number) =>
    db.run('UPDATE tickets SET done_at = ? WHERE id = ?', new Date(time).toISOString(), ticketByKey(app, key).id)
  const archived = () => listArchive(app, { projectId: null, tags: [], text: '', before: null }).map(({ key }) => key)
  return { app, done, doneAt, setDoneAt, archived }
}

test('a ticket goes to the archive after the configured days in Done', async (t) => {
  const { app, done, setDoneAt, archived } = await openApp(t)
  const time = Date.parse('2030-01-31T12:00:00Z')
  for (const [title, age] of [['above', 7 * DAY + 1], ['at', 7 * DAY], ['below', 7 * DAY - 1]] as const) {
    setDoneAt(done(title), time - age)
  }
  createTicket(app, HUMAN, {
    clientId: null, projectId: 'demo', title: 'open', description: '', status: 'review', tags: [], mediaIds: [], claim: false,
  })
  const events: ChangeEvent[] = []
  app.db.onChange = (event) => events.push(event)
  archiveDue(app, new Date(time))
  assert.deepEqual(archived(), ['DEMO-2', 'DEMO-1'])
  assert.deepEqual(events.map(({ ticketKeys }) => ticketKeys!.sort()), [['DEMO-1', 'DEMO-2']])
  const times = app.db.all<{ time: string }>('SELECT DISTINCT archived_at AS time FROM tickets WHERE archived_at NOT NULL')
  assert.deepEqual(times.map((row) => row.time), ['2030-01-31T12:00:00.000Z'])
  const state = boardState(app, HUMAN)
  assert.deepEqual(state.tickets.map(({ key }) => key).sort(), ['DEMO-3', 'DEMO-4'])
  assert.deepEqual([state.projects[0]!.counts.done, state.projects[0]!.counts.review], [1, 1])
})

test('the setting: never, a new value acts at once, and the last move to Done counts', async (t) => {
  const { app, done, doneAt, setDoneAt, archived } = await openApp(t)
  const first = done('first')
  setDoneAt(first, Date.now() - 5 * DAY)
  setSettings(app, HUMAN, { archiveDoneDays: null })
  archiveDue(app, new Date('2099-01-01'))
  assert.deepEqual(archived(), [])
  setSettings(app, HUMAN, { archiveDoneDays: 6 })
  assert.deepEqual(archived(), [])
  setSettings(app, HUMAN, { archiveDoneDays: 5 })
  assert.deepEqual(archived(), [first])

  restoreTicket(app, HUMAN, first)
  assert.ok(Date.parse(doneAt(first)) > Date.now() - DAY)
  archiveDue(app, new Date(Date.now() + 5 * DAY - 60_000))
  assert.deepEqual(archived(), [])
  setDoneAt(first, Date.now() - 4 * DAY)
  moveTicket(app, HUMAN, first, { status: 'review' })
  archiveDue(app, new Date(Date.now() + 100 * DAY))
  moveTicket(app, HUMAN, first, { status: 'done' })
  archiveDue(app, new Date(Date.now() + 2 * DAY))
  assert.deepEqual(archived(), [])
  archiveDue(app, new Date(Date.now() + 5 * DAY))
  assert.deepEqual(archived(), [first])
  const events: ChangeEvent[] = []
  app.db.onChange = (event) => events.push(event)
  setSettings(app, HUMAN, { archiveDoneDays: 30 })
  assert.deepEqual(events, [{ topics: ['settings'] }])
  // Only the setting for the archive looks for due tickets.
  setDoneAt(done('second'), Date.now() - 40 * DAY)
  setSettings(app, HUMAN, { theme: 'iris', appearance: 'dark' })
  assert.deepEqual(events.at(-1), { topics: ['settings', 'theme'] })
  assert.deepEqual(archived(), [first])
  setSettings(app, HUMAN, { archiveDoneDays: 30 })
  assert.equal(archived().length, 2)
  assert.throws(() => setSettings(app, { type: 'agent', threadId: 'x' }, { archiveDoneDays: 1 }), /Only the user/)
})

test('60 tickets that were archived at the same moment come complete over two pages', async (t) => {
  const { app, done } = await openApp(t)
  const keys = Array.from({ length: 60 }, (_, index) => done(`Ticket ${index}`))
  archiveDue(app, new Date('2099-01-01'))
  const page = (before: string | null) =>
    listArchive(app, { projectId: 'demo', tags: [], text: 'ticket', before }).map(({ key }) => key)
  const first = page(null)
  const second = page(first.at(-1)!)
  assert.deepEqual([first.length, second.length], [50, 10])
  assert.deepEqual([...first, ...second], keys.reverse())
  assert.deepEqual(page(second.at(-1)!), [])
  restoreTicket(app, HUMAN, first[0]!)
  assert.throws(() => page(first[0]!), /DEMO-60 is no longer in the archive/)
})

test('a restart archives what became due while the server was off', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Old', { status: 'done' })
  await board.kill()
  const database = new DatabaseSync(join(board.home, 'kanban.db'))
  database.prepare('UPDATE tickets SET done_at = ?').run(new Date(Date.now() - 8 * DAY).toISOString())
  database.close()
  await board.start()
  assert.notEqual((await board.ticket('DEMO-1')).archivedAt, null)
})

test('an archived ticket: not on the board, but found with a mark, and it takes everything except a move', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: 'agent-1', projectId: DEMO, title: 'Agent' })
  const agent = <T>(method: string, path: string, body?: object) => board.agent<T>('agent-1', method, path, body)
  await board.createTicket('Needle', { status: 'review', tags: ['ui'], description: 'Rounding' })
  await agent('POST', '/agent/questions', { question: 'Color?', options: ['Red', 'Blue'], ticketKey: 'DEMO-1' })
  const commit = { hash: 'a'.repeat(40), patchId: null, subject: 'Fix', committedAt: '2030-01-01T00:00:00Z', files: ['a.ts'] }
  await agent('POST', '/agent/tickets/DEMO-1/commits', { commits: [commit] })

  const archived = await board.web<TicketDetail>('POST', '/api/tickets/DEMO-1/archive')
  assert.equal(archived.status, 'review')
  const again = await agent<TicketDetail>('POST', '/agent/tickets/DEMO-1/archive')
  assert.equal(again.archivedAt, archived.archivedAt)
  const state = await board.state()
  assert.deepEqual(state.tickets, [])
  assert.equal(state.projects.find(({ id }) => id === DEMO)!.counts.review, 0)
  assert.deepEqual(await agent('GET', '/agent/tickets'), [])
  const listed = await agent<TicketSummary[]>('GET', '/agent/tickets?archived=1')
  assert.deepEqual(listed.map(({ key }) => key), ['DEMO-1'])
  assert.deepEqual(await agent('GET', '/agent/tickets?archived=1&status=done'), [])
  const [hit] = await agent<SearchHit[]>('GET', '/agent/search?q=needle')
  assert.equal(hit!.archived, true)
  const { tickets } = await agent<LookupResult>('POST', '/agent/lookup', { path: 'a.ts' })
  assert.deepEqual(tickets.map(({ key, archived: mark }) => [key, mark]), [['DEMO-1', true]])

  const refused = [
    board.webRaw('POST', '/api/tickets/DEMO-1/move', { status: 'done' }),
    board.agentRaw('agent-1', 'POST', '/agent/tickets/DEMO-1/move', { status: 'in_progress' }),
    board.agentRaw('agent-1', 'POST', '/agent/tickets/DEMO-1/claim', { takeover: true }),
  ]
  for (const response of await Promise.all(refused)) {
    assert.equal(response.status, 409)
    assert.equal(errorOf(response).message, 'DEMO-1 is archived. Restore it first.')
  }
  await board.createTicket('Neighbor', { status: 'review' })
  const before = await board.webRaw('POST', '/api/tickets/DEMO-2/move', { status: 'review', before: 'DEMO-1' })
  assert.equal(before.status, 409)

  await board.comment('DEMO-1', 'Still a comment')
  assert.match((await board.messages(1))[0]!, /Comment from the user on DEMO-1:\nStill a comment/)
  assert.equal((await board.question('Q-1')).status, 'open')
  await board.web('POST', '/api/questions/Q-1/answer', { option: 0 })
  await board.web('PUT', '/api/tickets/DEMO-1/tags', { tags: ['ui', 'later'] })
  await agent('POST', '/agent/tickets/DEMO-1/docs', { title: 'Why', body: 'Because' })

  const find = async (query: string) => (await board.web<TicketSummary[]>('GET', `/api/archive?${query}`)).length
  const counts = await Promise.all(
    ['', 'q=needle%20because%20red%20still', 'q=needle%20absent', 'tag=ui', 'tag=no', `projectId=${DEMO}`, `projectId=${GARDEN}`].map(find),
  )
  assert.deepEqual(counts, [1, 1, 0, 1, 0, 1, 0])

  const inProject = { cwd: join(board.home, 'work/demo') }
  assert.match((await runCli(board.home, ['show', 'DEMO-1'], inProject)).stdout, new RegExp(`\nArchived: ${archived.archivedAt}\n`))
  assert.equal((await runCli(board.home, ['list', '--archived'], inProject)).stdout, 'DEMO-1  review  Needle  #later #ui  (archived)\n')
  assert.equal((await runCli(board.home, ['restore', 'DEMO-1'], inProject)).stdout, 'DEMO-1  review  Needle  #later #ui\n')
  assert.equal((await runCli(board.home, ['archive', 'DEMO-1'], inProject)).code, 0)
  const restored = await board.web<TicketDetail>('POST', '/api/tickets/DEMO-1/restore')
  assert.equal(restored.archivedAt, null)
  assert.ok(restored.position < (await board.ticket('DEMO-2')).position)
  assert.equal((await board.notifications()).filter(({ kind }) => kind !== 'question').length, 0)
  await board.web('POST', '/api/tickets/DEMO-1/archive')
  await board.web('DELETE', '/api/tickets/DEMO-1')
})

test('restore of a Todo ticket: the chat hears of it exactly once', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const change = (key: string, action: string) => board.web('POST', `/api/tickets/${key}/${action}`)
  await board.createTicket('Told')
  await board.messages(1)
  await change('DEMO-1', 'archive')
  await change('DEMO-1', 'restore')
  await board.messages(1)

  // A new move to Todo that the chat never heard of.
  await board.move('DEMO-1', 'backlog')
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: null })
  await board.move('DEMO-1', 'todo')
  await board.createTicket('Archived before the send')
  await change('DEMO-1', 'archive')
  await change('DEMO-2', 'archive')
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: CHAT })
  await board.messages(1)
  await change('DEMO-1', 'restore')
  await change('DEMO-2', 'restore')
  await change('DEMO-2', 'restore')
  assert.match((await board.messages(2))[1]!, /Tickets in Todo:\n- DEMO-1 Told\n- DEMO-2 Archived before the send\n\n/)
})

test('a restore by an agent announces nothing, a comment still goes out', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Waits')
  await board.comment('DEMO-1', 'Only this')
  await board.web('POST', '/api/tickets/DEMO-1/archive')
  await board.agent('agent-1', 'POST', '/agent/tickets/DEMO-1/restore')
  await board.registerChat()
  const [message] = await board.messages(1)
  assert.doesNotMatch(message!, /Tickets in Todo/)
  assert.match(message!, /Comment from the user on DEMO-1:\nOnly this/)
})

test('an archived ticket leaves a message that waits', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  await board.registerChat()
  await board.createTicket('Waits')
  await board.web('POST', '/api/tickets/DEMO-1/archive')
  assert.equal(board.row<{ state: string }>('SELECT state FROM messages').state, 'cancelled')
  await settle()
  assert.equal(board.t3.messages(CHAT).length, 0)
})

const change = (board: Board, key: string, action: 'archive' | 'restore') =>
  board.web<TicketDetail>('POST', `/api/tickets/${key}/${action}`)
const retry = (board: Board, id: number) => board.web('POST', `/api/deliveries/${id}/retry`)
const messageStates = (board: Board) =>
  board.row<{ states: string }>('SELECT group_concat(state ORDER BY id) AS states FROM messages').states
const arriveLate = (board: Board) => board.t3.addMessage(CHAT, `Reference: ${board.firstRef()}`)

/** Registers the chat again, which makes the waiting message due. */
async function tryNow(board: Board): Promise<void> {
  for (const threadId of [null, CHAT]) await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId })
}

async function tryNowAndWait(board: Board): Promise<void> {
  const message = () => board.row<{ attempts: number; state: string }>('SELECT attempts, state FROM messages')
  const { attempts } = message()
  await tryNow(board)
  await waitFor('end of the send', () => message().attempts > attempts && message().state !== 'sending')
}

/** A board whose first send fails and whose next try waits for a call of nextTry(). */
async function boardAfterFailedSend(t: TestContext, titles = ['Once'], fields: object = {}) {
  const board = await Board.create(t, { timing: { retry1Ms: 60_000, quietMs: 1000, quietMaxMs: 60_000 } })
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  for (const title of titles) await board.createTicket(title, title === titles[0] ? {} : fields)
  await board.ticketDelivery('DEMO-1', 'failed once', ({ state, error }) => state === 'pending' && error !== null)
  board.t3.behave({})
  return { board, nextTry: () => tryNow(board) }
}

/** The user has a notification after three failed sends, and the next try waits. All sends still fail. */
async function boardAfterNotification(t: TestContext, titles = ['Once'], retry3Ms = 60_000) {
  const board = await Board.create(t, { timing: { retry3Ms, quietMs: 1000, quietMaxMs: 60_000 } })
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  for (const title of titles) await board.createTicket(title)
  await waitFor('notification', async () => (await board.notifications()).length === 1)
  return board
}

/** Newest first, with a mark for the unread ones. */
const noticesOf = async (board: Board) =>
  (await board.notifications()).map(({ title, readAt }) => title + (readAt === null ? ' unread' : ''))

/** All five sends of the first message fail. */
async function boardAfterFailedMessage(t: TestContext) {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  await board.createTicket('Once')
  const { id } = await board.ticketState('DEMO-1', 'failed')
  board.t3.behave({})
  return { board, id }
}

for (const { arrived, archivedDuringTry, states, sends } of [
  { arrived: true, archivedDuringTry: false, states: 'sent', sends: 1 },
  { arrived: true, archivedDuringTry: true, states: 'sent', sends: 1 },
  { arrived: false, archivedDuringTry: false, states: 'sent', sends: 2 },
  { arrived: false, archivedDuringTry: true, states: 'cancelled,sent', sends: 2 },
]) {
  const arrival = arrived ? 'that arrived late' : 'that did not arrive'
  const moment = archivedDuringTry ? 'after' : 'before'
  test(`archive and restore ${moment} the next try of a message ${arrival}: the chat has one message`, async (t) => {
    const { board, nextTry } = await boardAfterFailedSend(t)
    if (arrived) arriveLate(board)
    await change(board, 'DEMO-1', 'archive')
    if (archivedDuringTry) {
      await nextTry()
      await waitFor('end of the try', () => messageStates(board) !== 'pending')
    }
    await change(board, 'DEMO-1', 'restore')
    if (!archivedDuringTry) await nextTry()
    await board.ticketState('DEMO-1', 'sent')
    await board.messages(1)
    assert.equal(messageStates(board), states)
    assert.equal(board.t3.calls('send').length, sends)
  })
}

test('a parent and its Todo sub-ticket share a message that arrived late: a restore sends nothing', async (t) => {
  const { board, nextTry } = await boardAfterFailedSend(t, ['Parent', 'Part'], { parentKey: 'DEMO-1' })
  arriveLate(board)
  await change(board, 'DEMO-1', 'archive')
  await change(board, 'DEMO-1', 'restore')
  await nextTry()
  await board.ticketState('DEMO-2', 'sent')
  await board.messages(1)
  assert.equal(messageStates(board), 'sent')
})

test('an archived ticket that did not arrive causes no t3 call', async (t) => {
  const { board } = await boardAfterFailedSend(t)
  const { id } = (await board.ticket('DEMO-1')).delivery!
  await change(board, 'DEMO-1', 'archive')
  const calls = () => [board.t3.calls('show').length, board.t3.calls('send').length]
  const before = calls()
  await retry(board, id)
  await waitFor('cancelled', () => messageStates(board) === 'cancelled')
  await settle()
  assert.deepEqual(calls(), before)
})

test('of two tickets in an attempted message the archived one is not in the next try', async (t) => {
  const { board, nextTry } = await boardAfterFailedSend(t, ['Archived', 'Stays'])
  assert.equal(messageStates(board), 'pending')
  await change(board, 'DEMO-1', 'archive')
  await nextTry()
  assert.match((await board.messages(1))[0]!, /Tickets in Todo:\n- DEMO-2 Stays\n\nRead/)
})

test('a failed message stays failed through archive and restore, and only Retry sends it', async (t) => {
  const { board, id } = await boardAfterFailedMessage(t)
  assert.equal((await board.notifications())[0]!.readAt, null)
  await change(board, 'DEMO-1', 'archive')
  assert.deepEqual(await board.notifications(), [])
  await change(board, 'DEMO-1', 'restore')
  await settle()
  assert.equal(messageStates(board), 'failed')
  assert.equal(board.t3.calls('send').length, 5)
  await retry(board, id)
  await board.ticketState('DEMO-1', 'sent')
  await board.messages(1)
  assert.equal(messageStates(board), 'sent')
  assert.deepEqual(await board.notifications(), [])
})

test('Retry of an archived ticket finds a failed message that arrived late', async (t) => {
  const { board, id } = await boardAfterFailedMessage(t)
  await change(board, 'DEMO-1', 'archive')
  arriveLate(board)
  await retry(board, id)
  await waitFor('sent', () => messageStates(board) === 'sent')
  await change(board, 'DEMO-1', 'restore')
  await board.messages(1)
  assert.equal(messageStates(board), 'sent')
  assert.equal(board.t3.calls('send').length, 5)
})

test('a failed comment on an archived ticket keeps its notification', async (t) => {
  const { board } = await boardAfterFailedMessage(t)
  board.t3.behave({ send: { fail: 'before' } })
  await board.move('DEMO-1', 'backlog')
  await board.comment('DEMO-1', 'Read this')
  await waitFor('failed', () => messageStates(board) === 'cancelled,failed')
  await change(board, 'DEMO-1', 'archive')
  assert.equal((await board.notifications())[0]!.readAt, null)
})

test('archive during a send that fails but arrived late: the restore sends no second message', async (t) => {
  const board = await Board.create(t, { timing: { retry1Ms: 1500 } })
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
  await board.createTicket('Once')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await change(board, 'DEMO-1', 'archive')
  await waitFor('end of the send', () => messageStates(board) !== 'sending')
  board.t3.behave({})
  arriveLate(board)
  await change(board, 'DEMO-1', 'restore')
  await board.ticketState('DEMO-1', 'sent')
  await board.messages(1)
  assert.equal(messageStates(board), 'sent')
})

test('archive during the third send that fails makes no notification', async (t) => {
  const board = await Board.create(t, { timing: { retry3Ms: 60_000 } })
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 800, fail: 'before' } })
  await board.createTicket('Once')
  await waitFor('third send', () => board.t3.calls('send').length === 3)
  await change(board, 'DEMO-1', 'archive')
  await waitFor('end of the send', () => messageStates(board) !== 'sending')
  assert.deepEqual(await board.notifications(), [])
})

test('the notification of a failed message moves from an archived ticket to the other one', async (t) => {
  const board = await boardAfterNotification(t, ['A', 'B'])
  for (const _ of [4, 5]) await tryNowAndWait(board)
  assert.equal(messageStates(board), 'failed')
  assert.deepEqual(await noticesOf(board), ['DEMO-1 A unread'])
  await change(board, 'DEMO-1', 'archive')
  assert.deepEqual(await noticesOf(board), ['DEMO-2 B unread'])
})

test('the notification goes when a delete leaves only an archived ticket in the message', async (t) => {
  const board = await boardAfterNotification(t, ['A', 'B'])
  await change(board, 'DEMO-1', 'archive')
  await board.web('DELETE', '/api/tickets/DEMO-2')
  assert.equal(messageStates(board), 'pending')
  assert.deepEqual(await board.notifications(), [])
})

test('archive during the fifth send that fails: the notification of the third one goes', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 800, fail: 'before' } })
  await board.createTicket('Once')
  await waitFor('fifth send', () => board.t3.calls('send').length === 5)
  assert.deepEqual(await noticesOf(board), ['DEMO-1 Once unread'])
  await change(board, 'DEMO-1', 'archive')
  await waitFor('failed', () => messageStates(board) === 'failed')
  assert.deepEqual(await noticesOf(board), [])
})

test('a restored ticket whose fifth send fails gets a new notification', async (t) => {
  const board = await boardAfterNotification(t)
  const [first] = await board.notifications()
  await change(board, 'DEMO-1', 'archive')
  assert.deepEqual(await noticesOf(board), [])
  await change(board, 'DEMO-1', 'restore')
  for (const _ of [4, 5]) await tryNowAndWait(board)
  assert.equal(messageStates(board), 'failed')
  assert.deepEqual(await noticesOf(board), ['DEMO-1 Once unread'])
  assert.ok((await board.notifications())[0]!.id > first!.id)
})

test('a restored ticket gets a new notification while t3 cannot even check the chat', async (t) => {
  const board = await boardAfterNotification(t, ['Once'], 1500)
  const [first] = await board.notifications()
  board.t3.behave({ show: { fail: 'before' } })
  await change(board, 'DEMO-1', 'archive')
  await change(board, 'DEMO-1', 'restore')
  await waitFor('second notification', async () => (await board.notifications()).some(({ id }) => id > first!.id), 10_000)
  assert.deepEqual(await noticesOf(board), ['DEMO-1 Once unread'])
})

test('an archived ticket whose message becomes uncertain gets a new notification', async (t) => {
  const board = await boardAfterNotification(t)
  const [first] = await board.notifications()
  await change(board, 'DEMO-1', 'archive')
  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
  await tryNow(board)
  await waitFor('uncertain', () => messageStates(board) === 'uncertain')
  assert.deepEqual(await noticesOf(board), ['DEMO-1 Once unread'])
  assert.ok((await board.notifications())[0]!.id > first!.id)
})

test('without the T3 database the message of an archived ticket is uncertain, and Retry ends it', async (t) => {
  const { board, nextTry } = await boardAfterFailedSend(t)
  await change(board, 'DEMO-1', 'archive')
  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
  await nextTry()
  await waitFor('uncertain', () => messageStates(board) === 'uncertain')
  const [notification] = await board.notifications()
  assert.equal(notification!.readAt, null)
  await retry(board, board.row<{ id: number }>('SELECT id FROM messages').id)
  await waitFor('cancelled', () => messageStates(board) === 'cancelled')
  await settle()
  assert.equal(board.t3.calls('send').length, 1)
})

test('the settings are only for the user, and a project of T3 Code that is gone stays with its archive', async (t) => {
  const board = await Board.create(t)
  const theme = {
    theme: 't3', appearance: 't3', tokenSaver: 'off',
    tokenSaverAuto: { aheadOn: 10, aheadOff: 5, urgentLeft: 15 }, tokenSaverState: { isOn: false, accounts: [] },
  }
  assert.deepEqual(await board.web('GET', '/api/settings'), { archiveDoneDays: 7, ...theme })
  for (const days of [1, 3650, null]) {
    assert.deepEqual(await board.web('PUT', '/api/settings', { archiveDoneDays: days }), {
      archiveDoneDays: days,
      ...theme,
    })
  }
  for (const days of [0, 3651, 1.5, '7', undefined]) {
    assert.equal((await board.webRaw('PUT', '/api/settings', { archiveDoneDays: days })).status, 400)
  }
  for (const path of ['/agent/settings', '/api/settings', '/agent/archive']) {
    for (const method of ['GET', 'PUT']) {
      assert.equal((await board.agentRaw('agent-1', method, path, { archiveDoneDays: 1 })).status, 404, `${method} ${path}`)
    }
  }
  assert.deepEqual(await board.web('GET', '/api/settings'), { archiveDoneDays: null, ...theme })

  await board.createTicket('Last', { projectId: GARDEN, status: 'done' })
  await board.web('POST', '/api/tickets/GP-1/archive')
  await board.kill()
  board.t3.setProjects([{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  await board.start()
  const garden = async (): Promise<Project | undefined> => (await board.state()).projects.find(({ id }) => id === GARDEN)
  assert.equal((await garden())!.hidden, true)
  await board.web('DELETE', '/api/tickets/GP-1')
  assert.equal(await garden(), undefined)
})

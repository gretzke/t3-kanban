import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { startOrchestrator } from '../src/server/orchestrator.ts'
import { listProjects } from '../src/server/projects.ts'
import { createSubProject } from '../src/server/sub-projects.ts'
import type { OrchestratorState } from '../src/shared/types.ts'
import { agentIn, AreaApp, type Part } from './area-app.ts'
import { Board, DEMO, errorOf, GARDEN, settle, waitFor } from './harness.ts'
import { HOUR, MINUTE, until } from './schedule-app.ts'

/** The board starts a chat because somebody ordered one. */

const STARTING = 'The board is launching the orchestrator for Web.'

async function open(t: TestContext, chats: Part[] = [null]): Promise<AreaApp> {
  const a = await AreaApp.open(t, chats)
  a.t3.allowStart()
  a.t3.behave({ turn: { status: 'completed' } })
  return a
}

const order = (a: AreaApp, part: Part) => startOrchestrator(a.app, HUMAN, DEMO, a.id(part))

function stateOf(a: AreaApp, part: Part): OrchestratorState {
  const project = listProjects(a.app).find(({ id }) => id === DEMO)!
  return part === null ? project : project.subProjects.find(({ name }) => name === part)!
}

const started = (a: AreaApp) => a.t3.startedThreads(DEMO)
const rows = (a: AreaApp) => a.app.db.all<{ state: string; ref: string }>('SELECT state, ref FROM chat_starts ORDER BY id')
const states = (a: AreaApp) => rows(a).map(({ state }) => state)
/** The tickets in the messages after the first one of the board. */
const keysOf = (a: AreaApp, thread: string) => a.textsOf(thread).slice(1)

test('a new sub-project gets one chat with its title and its role, and then its tickets', async (t) => {
  const a = await open(t)
  a.world.isOnline = false
  const input = {
    clientId: crypto.randomUUID(),
    name: 'Shop front',
    responsibility: 'The pages of the shop.\nNot the payment.',
    folders: [],
    chat: 'new' as const,
    userAsked: true,
  }
  const view = await createSubProject(a.app, HUMAN, DEMO, input)
  assert.deepEqual([view.chatStart, view.orchestrator], ['starting', null])
  assert.equal((await createSubProject(a.app, HUMAN, DEMO, input)).id, view.id)
  const key = a.create(null, { subProjectId: view.id })
  await a.run()
  const { state, reason, error } = a.delivery(key)!
  assert.deepEqual([state, reason, error], ['pending', 'no_orchestrator', 'The board is launching the orchestrator for Shop front.'])
  assert.deepEqual([a.world.starts, a.textsOf('main')], [0, ['Demo has a new sub-project: Shop front']])
  assert.match(a.t3.messages('main')[0]!, /\nThe board starts an orchestrator chat for it\.\n/)

  a.world.isOnline = true
  await a.run()
  await a.run()
  a.world.restart()
  await a.run()
  const [chat, ...others] = started(a)
  assert.deepEqual([others, a.world.starts], [[], 1])
  assert.equal(a.t3.thread(chat!)!.title, 'Demo Shop front orchestrator')
  assert.equal(
    a.t3.messages(chat!)[0]!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
    `The user started this chat on the kanban board. The board registers it as the orchestrator chat of Demo / Shop front, a sub-project of Demo.

Responsible for: The pages of the shop.
Not the payment.

Do nothing yet. If you have the skills \`kanban\` and \`orchestrator\`, load them now. The board sends you the free tickets in Todo of the sub-project. \`kanban list\` shows all open ones, and \`kanban orchestrator\` shows this text again if somebody changes it.

The kanban board sent this message for the user.
End the turn with one short sentence.
Reference: REF`,
  )
  assert.deepEqual(keysOf(a, chat!), [`+${key}`])
  const part = listProjects(a.app)[0]!.subProjects.find(({ id }) => id === view.id)!
  assert.deepEqual([part.orchestrator!.id, part.chatStart], [chat, null])
  assert.equal(a.textsOf('main').length, 1)
})

test('after a failed start main gets the tickets, the area shows it for 24 hours, and a new order starts again', async (t) => {
  const a = await open(t)
  a.t3.behave({ start: { fail: 'before' } })
  order(a, 'Web')
  a.create('Web')
  await a.run()
  assert.deepEqual([a.world.starts, states(a), stateOf(a, 'Web').chatStart], [1, ['failed'], 'failed'])
  assert.deepEqual(a.got, { main: ['+DEMO-1 for Web'] })
  for (let hour = 0; hour < 25; hour++) await a.run(HOUR)
  assert.deepEqual([a.world.starts, stateOf(a, 'Web').chatStart], [1, null])
  assert.deepEqual(a.world.notifications(), [])

  a.t3.behave({})
  order(a, 'Web')
  assert.equal(stateOf(a, 'Web').chatStart, 'starting')
  await a.run()
  const [chat] = started(a)
  assert.deepEqual([a.world.starts, a.area('Web').chat], [2, chat])
  // The new chat hears of the free ticket that main was told about.
  assert.deepEqual(keysOf(a, chat!), ['+DEMO-1'])
})

test('the user has no limit, and the orders do not count for a due ticket', async (t) => {
  const a = await open(t, [])
  for (let count = 0; count < 7; count++) {
    a.t3.behave({ start: { fail: 'before' } })
    order(a, null)
    await a.run()
  }
  assert.equal(a.world.starts, 7)
  a.t3.behave({})
  a.create(null, { startAt: a.world.now(MINUTE) })
  await a.minutes(2)
  assert.equal(a.world.starts, 8)
  assert.deepEqual(keysOf(a, a.area(null).chat!), ['+DEMO-1'])
})

test('an agent can order 5 chats in 24 hours', async (t) => {
  const a = await open(t)
  const create = (name: string, chat: 'new' | null) =>
    createSubProject(a.app, agentIn('main'), DEMO, { clientId: null, name, responsibility: 'Text', folders: [], chat, userAsked: true })
  for (let count = 1; count <= 5; count++) await create(`Part ${count}`, 'new')
  await assert.rejects(create('Part 6', 'new'), {
    code: 'conflict',
    message:
      'The board launched 5 orchestrators for this project in 24 hours. Use --no-chat, or ask the user to launch the orchestrator on the board.',
  })
  assert.equal(listProjects(a.app)[0]!.subProjects.length, 7)
  await create('Part 6', null)
  order(a, 'Web')
  a.world.advance(25 * HOUR)
  await create('Part 7', 'new')
  // The creator knows of them.
  assert.ok(!a.messages.some(({ news }) => news === 'sub_project'))
})

test('a start with an unclear result registers the thread that appeared', async (t) => {
  const a = await open(t)
  a.t3.behave({ start: { fail: 'after' } })
  order(a, 'Web')
  await a.run()
  await a.run()
  assert.deepEqual([a.world.starts, states(a), a.area('Web').chat], [1, ['started'], started(a)[0]])
})

for (const [name, change, isAdopted] of [
  ['it is live', () => {}, true],
  ['the user settled it', (a: AreaApp, id: string) => a.settle(id), false],
  ['it is the chat of another part', (a: AreaApp, id: string) => a.register('Api', id), false],
  ['it is archived', (a: AreaApp, id: string) => a.end(id), false],
] as [string, (a: AreaApp, id: string) => void, boolean][]) {
  test(`the thread of a failed start appears later, and ${name}: the next order ${isAdopted ? 'takes it' : 'starts another one'}`, async (t) => {
    const a = await open(t)
    a.t3.behave({ start: { fail: 'before' } })
    order(a, 'Web')
    await a.run()
    a.t3.behave({})
    const late = a.t3.startThread(DEMO, 'Demo Web orchestrator', `Reference: ${rows(a)[0]!.ref}`)
    await a.run(MINUTE)
    // Without a new order nothing happens.
    assert.equal(a.area('Web').chat, null)
    change(a, late)
    order(a, 'Web')
    await a.run(MINUTE)
    await a.run(MINUTE)
    const others = started(a).filter((id) => id !== late)
    assert.equal(others.length, isAdopted ? 0 : 1)
    assert.equal(a.area('Web').chat, isAdopted ? late : others[0])
    assert.equal(stateOf(a, 'Web').chatStart, null)
  })
}

test('the late thread of a due start is the chat of a sub-project now: main gets another one', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ start: { fail: 'before' } })
  a.create(null, { startAt: a.world.now(MINUTE) })
  await a.run(MINUTE)
  assert.deepEqual(states(a), ['failed'])
  a.t3.behave({})
  const late = a.t3.startThread(DEMO, 'Orchestrator', `Reference: ${rows(a)[0]!.ref}`)
  a.register('Web', late)
  await a.run(MINUTE)
  assert.deepEqual([a.area(null).chat, a.area('Web').chat], [null, late])
  await a.run(HOUR)
  await a.run(MINUTE)
  const [chat] = started(a).filter((id) => id !== late)
  assert.deepEqual([a.area(null).chat, a.area('Web').chat, states(a)], [chat, late, ['started', 'started']])
  assert.deepEqual(keysOf(a, chat!), ['+DEMO-1'])
})

test('a start that a killed server left open ends if the project is hidden now, so the sub-project can be deleted', async (t) => {
  const a = await open(t)
  const ref = 'kb-200000000000'
  a.app.db.run(
    `INSERT INTO chat_starts (project_id, sub_project_id, ref, title, state, origin, attempt_at)
     VALUES (?, ?, ?, 'Left', 'starting', 'user', ?)`,
    DEMO,
    a.id('Web'),
    ref,
    a.world.now(),
  )
  a.t3.startThread(DEMO, 'Left', `Reference: ${ref}`)
  a.app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)
  await a.run()
  assert.deepEqual([states(a), a.area('Web').chat, a.world.starts], [['dropped'], null, 0])

  // Also if the user reopened the old chat, and not before the old command ended.
  a.app.db.run("UPDATE chat_starts SET state = 'starting'")
  a.register('Api', 'old')
  a.app.db.run("UPDATE chat_starts SET state = 'starting', sub_project_id = ?", a.id('Api'))
  let waits = 0
  const waitForOldStart = a.app.t3.waitForOldStart.bind(a.app.t3)
  t.mock.method(a.app.t3, 'waitForOldStart', (...values: Parameters<typeof waitForOldStart>) => (waits++, waitForOldStart(...values)))
  await a.run()
  assert.deepEqual([states(a), a.area('Api').chat, waits], [['dropped'], 'old', 1])

  a.delete('Web')
  assert.deepEqual(a.app.db.all<{ name: string }>('SELECT name FROM sub_projects WHERE deleted_at IS NULL').map(({ name }) => name), ['Api'])
})

test('two orders at once start one chat', async (t) => {
  const a = await open(t)
  order(a, 'Web')
  order(a, 'Web')
  await Promise.all([a.run(), a.run()])
  await a.run()
  assert.deepEqual([a.world.starts, states(a)], [1, ['started']])
})

test('a new chat of the main part replaces a settled one, and its dispatcher ends', async (t) => {
  const a = await open(t)
  a.addDispatcher(null)
  a.settle('main')
  a.create(null)
  await a.deliver()
  order(a, null)
  await a.run()
  const chat = a.area(null).chat!
  assert.deepEqual([started(a), a.area(null).dispatcher], [[chat], null])
  assert.equal(a.t3.thread(chat)!.title, 'Demo orchestrator')
  assert.match(
    a.t3.messages(chat)[0]!,
    /^The user started this chat on the kanban board\. The board registers it as the orchestrator chat of Demo\.\n\nDo nothing yet\./,
  )
  assert.deepEqual(keysOf(a, chat), ['+DEMO-1'])
  assert.deepEqual(a.got, {})
})

test('example 8: the dispatcher of an archived chat gets nothing while a new chat starts', async (t) => {
  const a = await open(t, [null, 'Web'])
  a.addDispatcher('Web')
  a.end('web')
  order(a, 'Web')
  a.create('Web')
  await a.deliver()
  assert.equal(a.delivery('DEMO-1')!.error, STARTING)
  await a.run()
  assert.deepEqual(a.got, {})
  assert.deepEqual(keysOf(a, a.area('Web').chat!), ['+DEMO-1'])
})

test('the user chooses a chat, or reopens the old one, before the start: no thread starts', async (t) => {
  const a = await open(t, [null, 'Web'])
  a.world.isOnline = false
  a.settle('web')
  order(a, 'Web')
  await a.run()
  a.settle('web', false)
  await a.run()
  assert.deepEqual([states(a), a.area('Web').chat], [['dropped'], 'web'])

  a.settle('web')
  order(a, 'Web')
  a.register('Web', 'old')
  await a.run()
  a.world.isOnline = true
  await a.run()
  assert.deepEqual([states(a), a.area('Web').chat, a.world.starts], [['dropped', 'dropped'], 'old', 0])
})

for (const [name, chosen] of [
  ['clears', null],
  ['chooses', 'old'],
] as const) {
  test(`the user ${name} the chat while the start runs: the new thread is not registered`, async (t) => {
    const a = await open(t)
    a.t3.behave({ start: { isHeld: true } })
    order(a, 'Web')
    const running = a.run()
    await until('the start', () => a.world.starts === 1)
    a.register('Web', chosen)
    a.t3.behave({})
    await running
    a.world.restart()
    await a.run()
    assert.deepEqual([started(a).length, states(a), a.area('Web').chat], [1, ['dropped'], chosen])
    assert.equal(stateOf(a, 'Web').chatStart, null)
  })
}

test('a due ticket next to an order for the main part: one chat, which gets the ticket', async (t) => {
  const a = await open(t, [])
  a.create(null, { startAt: a.world.now(MINUTE) })
  a.world.advance(MINUTE)
  order(a, null)
  await a.run()
  await a.minutes(2)
  assert.equal(a.world.starts, 1)
  assert.deepEqual(keysOf(a, a.area(null).chat!), ['+DEMO-1'])
})

test('a start that a killed server left open is carried on, also if its due ticket was claimed', async (t) => {
  const a = await open(t, [])
  for (const [part, origin] of [
    ['Web', 'user'],
    [null, 'due'],
  ] as const) {
    const ref = `kb-${origin === 'due' ? '1' : '2'}`.padEnd(15, '0')
    a.app.db.run(
      "INSERT INTO chat_starts (project_id, sub_project_id, ref, title, state, origin, attempt_at) VALUES (?, ?, ?, 'Left', 'starting', ?, ?)",
      DEMO,
      a.id(part),
      ref,
      origin,
      a.world.now(),
    )
    const thread = a.t3.startThread(DEMO, 'Left', `Reference: ${ref}`)
    await a.run()
    assert.equal(a.area(part).chat, thread)
  }
  assert.deepEqual([states(a), a.world.starts], [['started', 'started'], 0])
})

test('an order that is not possible', async (t) => {
  const a = await open(t, [null, 'Web'])
  assert.throws(() => order(a, 'Web'), { code: 'conflict', message: 'Demo / Web has an orchestrator chat. Clear it first.' })
  assert.throws(() => order(a, null), { code: 'conflict', message: 'Demo has an orchestrator chat. Clear it first.' })
  assert.throws(() => startOrchestrator(a.app, agentIn('main'), DEMO, null), { code: 'forbidden' })
  a.app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)
  assert.throws(() => order(a, 'Api'), { code: 'bad_request' })
  assert.deepEqual(states(a), [])
})

test('an order starts without a list even when list is held', async (t) => {
  const a = await open(t)
  a.t3.behave({ list: { isHeld: true } })
  order(a, 'Web')
  const check = a.world.schedule.check(new Date())
  await until('the first call', () => a.world.starts > 0 || a.t3.calls('list').length > 0)
  const calls = [a.world.starts, a.t3.calls('list').length]
  a.t3.behave({})
  await check
  assert.deepEqual(calls, [1, 0])
})

test('an order for Web starts during a held start for the main part', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ start: { isHeld: true } })
  order(a, null)
  const main = a.world.schedule.check(new Date())
  await until('the main start', () => a.world.starts === 1)
  order(a, 'Web')
  const web = a.world.schedule.check(new Date())
  let finished = false
  void web.then(() => (finished = true))
  await until('the second start or the end of the check', () => finished || a.world.starts === 2)
  const beforeRelease = a.world.starts
  a.t3.behave({})
  await Promise.all([main, web])
  assert.equal(beforeRelease, 2)
  assert.equal(a.world.starts, 2)
  assert.deepEqual([a.area(null).chat, a.area('Web').chat].sort(), started(a).sort())
  assert.equal(started(a).length, 2)
})

test('an order starts during the held list of a due ticket of the same project', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ list: { isHeld: true } })
  a.world.scheduled('Table')
  a.world.advance(MINUTE)
  const due = a.world.schedule.check(new Date())
  await until('the due list', () => a.t3.calls('list').length === 1)
  order(a, null)
  await a.world.schedule.check(new Date())
  const beforeRelease = a.world.starts
  a.t3.behave({})
  await due
  await a.minutes(2)
  assert.equal(beforeRelease, 1)
  assert.equal(a.world.starts, 1)
  assert.deepEqual(keysOf(a, a.area(null).chat!), ['+DEMO-1'])
})

test('a second check skips the running due start', async (t) => {
  const a = await open(t, [])
  const wait = t.mock.method(a.app.t3, 'waitForOldStart', async () => {})
  a.t3.behave({ start: { isHeld: true } })
  a.world.scheduled('Table')
  a.world.advance(MINUTE)
  const due = a.world.schedule.check(new Date())
  await until('the due start', () => a.world.starts === 1)
  await a.world.schedule.check(new Date())
  a.t3.behave({})
  await due
  await a.deliver()
  assert.equal(wait.mock.callCount(), 0)
  assert.equal(a.world.starts, 1)
  assert.deepEqual(states(a), ['started'])
})

test('registration and the link appear together after show', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ show: { isHeld: true } })
  order(a, null)
  const check = a.world.schedule.check(new Date())
  await until('the link lookup', () => a.t3.calls('show').length > 0)
  const during = stateOf(a, null)
  a.t3.behave({})
  await check
  await a.deliver()
  assert.deepEqual([during.chatStart, during.orchestrator], ['starting', null])
  const chat = stateOf(a, null).orchestrator!
  assert.equal(chat.link, 'https://app.example.com/threads/' + chat.id)
})

test('a failed link lookup still registers the chat', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ show: { fail: 'before' } })
  order(a, null)
  await a.run()
  assert.equal(stateOf(a, null).orchestrator!.id, started(a)[0])
})

test('an unclear launch checks the thread again after the link lookup', async (t) => {
  const a = await open(t, [])
  a.t3.behave({ start: { fail: 'after' }, show: { isHeld: true } })
  order(a, null)
  const running = a.run()
  await until('the recovery lookup', () => a.t3.calls('show').length === 1)
  a.settle(started(a)[0]!)
  a.t3.behave({})
  await running
  assert.equal(a.area(null).chat, null)
  assert.deepEqual(states(a), ['started'])
  assert.equal(a.world.starts, 1)
})

/* On a real server. */

for (const [moment, behavior] of Object.entries({
  'before the thread is there': { beforeMs: 1500 },
  'after the thread is there': { afterMs: 1500 },
})) {
  test(`SIGKILL ${moment}: one chat, also with a title outside of ASCII`, async (t) => {
    const board = await Board.create(t, { allowStart: true })
    await board.registerChat()
    board.t3.behave({ start: behavior })
    const body = { clientId: crypto.randomUUID(), name: 'Größe – Übersicht', responsibility: 'Sizes' }
    const { id, chatStart } = await board.web<{ id: number; chatStart: string }>('POST', `/api/projects/${DEMO}/sub-projects`, body)
    assert.equal(chatStart, 'starting')
    await waitFor('the start', () => board.t3.calls('start').length === 1)
    if ('afterMs' in behavior) await waitFor('the thread', () => board.t3.startedThreads(DEMO).length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    const ticket = await board.createTicket('Table', { subProjectId: id })
    const chat = await waitFor('the chat', async () => (await board.state()).projects[0]!.subProjects[0]!.orchestrator?.id)
    const [, news] = await board.messages(2, chat)
    assert.ok(news!.includes(`- ${ticket.key} Table`))
    await settle()
    assert.deepEqual([board.t3.startedThreads(DEMO), board.t3.calls('start').length], [[chat], 1])
    const refused = await board.webRaw('POST', `/api/projects/${DEMO}/orchestrator/start`, { subProjectId: id })
    assert.equal(errorOf(refused).message, 'Demo / Größe – Übersicht has an orchestrator chat. Clear it first.')
  })
}

test('an order starts while three sends are still held', async (t) => {
  const senders = ['garden', 'market', 'studio']
  const projects = [DEMO, ...senders].map((id) => ({ id, title: id, root: '/tmp/' + id }))
  const board = await Board.create(t, { allowStart: true, timing: { startCheckMs: HOUR, t3CallMs: 5 * MINUTE }, projects })
  for (const id of senders) await board.registerChat(id, id)
  board.t3.behave({ send: { isHeld: true } })
  for (const projectId of senders) await board.createTicket('Table', { projectId })
  await waitFor('three sends', () => board.t3.calls('send').length === 3)
  await board.web('POST', `/api/projects/${DEMO}/orchestrator/start`)
  await waitFor('the start while the sends are held', () => board.t3.calls('start').length === 1)
  assert.equal(board.row<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE state = 'sending'").n, 3)
  assert.deepEqual(senders.flatMap((id) => board.t3.messages(id)), [])
  board.t3.behave({})
  await waitFor('the three messages', () => senders.every((id) => board.t3.messages(id).length === 1))
})

test('a restart waits for the old process and uses both saved titles', async (t) => {
  const board = await Board.create(t, { allowStart: true, timing: { startCheckMs: HOUR, t3CallMs: 5 * MINUTE } })
  // Simulate an order saved before project names were part of the title.
  async function restartWithOrder(project: string) {
    await board.kill()
    const db = new DatabaseSync(join(board.home, 'kanban.db'))
    try {
      db.prepare(`INSERT INTO chat_starts (project_id, ref, title, state, origin, attempt_at)
                  VALUES (?, ?, 'Orchestrator', 'requested', 'user', ?)`).run(project, crypto.randomUUID(), new Date().toISOString())
    } finally {
      db.close()
    }
    await board.start()
  }
  board.t3.behave({ start: { isHeldAfter: true } })
  await restartWithOrder(DEMO)
  const left = await waitFor('the first thread', () => board.t3.startedThreads(DEMO)[0])
  await restartWithOrder(GARDEN)
  const other = await waitFor('the other thread during recovery', () => board.t3.startedThreads(GARDEN)[0])
  const chats = async () => (await board.state()).projects.map((p) => p.orchestrator?.id)
  assert.deepEqual(await chats(), [undefined, undefined])
  assert.deepEqual(board.t3.calls('start').map((args) => args[3]), ['Orchestrator', 'Orchestrator'])
  board.t3.behave({})
  await waitFor('both registrations', async () => (await chats()).every(Boolean))
  assert.deepEqual((await chats()).sort(), [left, other].sort())
  assert.equal(board.t3.calls('start').length, 2)
})

test('SIGKILL during a main launch with a long title and special characters leaves one chat', async (t) => {
  const title = 'Größe "A" $(x) – ' + 'Ü'.repeat(250)
  const board = await Board.create(t, {
    projects: [{ id: DEMO, title, root: '/tmp/demo' }],
    allowStart: true,
    timing: { startCheckMs: HOUR, t3CallMs: 5 * MINUTE },
  })
  board.t3.behave({ start: { isHeld: true } })
  await board.web('POST', `/api/projects/${DEMO}/orchestrator/start`)
  await waitFor('the start', () => board.t3.calls('start').length === 1)
  await board.kill()
  await board.start()
  await waitFor('the match of the old process', () =>
    readFileSync(join(board.home, 'logs/server.log'), 'utf8').includes(' info chat.waiting-for-process '),
  )
  board.t3.behave({})
  const id = await waitFor('the registration', async () => (await board.state()).projects[0]!.orchestrator?.id)
  assert.deepEqual(board.t3.startedThreads(DEMO), [id])
  assert.equal(board.t3.calls('start').length, 1)
  assert.equal(board.t3.thread(id)!.title, title.slice(0, 187) + ' orchestrator')
})

test('SIGTERM during show leaves the launch open until recovery gets the link', async (t) => {
  const board = await Board.create(t, { allowStart: true, timing: { startCheckMs: HOUR, t3CallMs: 5 * MINUTE } })
  board.t3.behave({ show: { isHeld: true } })
  await board.web('POST', `/api/projects/${DEMO}/orchestrator/start`)
  await waitFor('the first lookup', () => board.t3.calls('show').length === 1)
  const stopped = board.kill('SIGTERM')
  await waitFor('the closed listener', async () => {
    try {
      await board.state()
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ECONNREFUSED'
    }
  })
  board.t3.behave({})
  await stopped
  assert.equal(board.row<{ state: string }>('SELECT state FROM chat_starts').state, 'starting')
  board.t3.behave({ show: { isHeld: true } })
  await board.start()
  await waitFor('the recovery lookup', () => board.t3.calls('show').length === 2)
  const project = async () => (await board.state()).projects.find(({ id }) => id === DEMO)!
  const during = await project()
  board.t3.behave({})
  assert.deepEqual([during.chatStart, during.orchestrator], ['starting', null])
  const chat = await waitFor('registration with the link', async () => (await project()).orchestrator)
  assert.equal(chat.link, 'https://app.example.com/threads/' + chat.id)
  assert.deepEqual(board.t3.startedThreads(DEMO), [chat.id])
  assert.equal(board.t3.calls('start').length, 1)
})

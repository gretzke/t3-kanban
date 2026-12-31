import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { localTime } from '../src/shared/time.ts'
import { deliveryOfQuestion, retryDelivery } from '../src/server/outbox.ts'
import { saveOrchestrator } from '../src/server/orchestrator.ts'
import type { HandOverInfo } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import {
  addDispatcherThread,
  DISPATCHER,
  DispatcherApp,
  dispatcherBoard,
  handOverRaw,
  note,
  readDispatcher,
  registerRaw,
  replaceDispatcher,
} from './dispatcher-app.ts'
import { minutesAgo } from './fake-agents.ts'
import { type Board, CHAT, DEMO, errorOf, GARDEN, waitFor, type Response } from './harness.ts'
import { MINUTE, until } from './schedule-app.ts'
import { hideT3 } from './watch-board.ts'

/** A dispatcher with a large context ends its work, and the board keeps the messages until the next one registers. */

const LAST_LINE = 'Do the work and update the board. Then end the turn with one short sentence. The user does not read it.'
const CHAT_LINE = 'Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.'
const full = (tokens: string) =>
  `Your context has ${tokens} tokens, so a fresh dispatcher takes over. Record this message on the board: write what is still open into its ticket, and move a closed ticket with open work back to Todo. Start no new agent, except for an urgent ticket. When none of your agents works, write the state of all open work into the tickets and run \`kanban dispatcher hand-over\`. It tells you how to end the turn.`
const instructions = (cmd: string) => `The board keeps all messages for the next dispatcher. Now end your turn with exactly this text: REPLACE

If something wakes you after that, do no work. Pass it on with \`${cmd} dispatcher send "<text>"\` and end the turn with one short sentence, not with REPLACE.`

const refusal = (response: Response) => [response.status, errorOf(response).message]
const ON_ITS_WAY = [
  409,
  'One more message is on its way to you. End your turn with one short sentence. The message wakes you, then run this command again.',
]
const stillWork = (titles: string) => [
  409,
  `These agents still work or wait: ${titles}. End your turn with one short sentence. When the end of the last one wakes you, run this command again.`,
]

/** One message of each kind that a dispatcher gets. */
async function sendEachKind(app: DispatcherApp): Promise<string[]> {
  app.world.create('Fix the login')
  await app.world.deliver()
  app.note('The release waits.')
  await app.world.deliver()
  app.answeredQuestion(DISPATCHER, 'Which color?')
  await app.world.deliver()
  app.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, app.world.now())
  await app.pass(20)
  const messages = app.messages()
  const kinds = [/^New on the kanban board/, /^Message from the orchestrator chat/, /^The user answered/, /^Agents without activity/]
  assert.equal(messages.length, kinds.length)
  messages.forEach((message, index) => assert.match(message, kinds[index]!))
  return messages
}

for (const [name, usage, line] of [
  ['one token below the limit', { usedTokens: 99_999, maxTokens: 1_000_000 }, LAST_LINE],
  ['at the limit', { usedTokens: 100_000, maxTokens: 1_000_000 }, full('100k')],
  ['above the limit', { usedTokens: 132_400, maxTokens: 1_000_000 }, full('132k')],
  ['an unknown context', null, LAST_LINE],
] as const) {
  test(`the last lines of each message to a dispatcher: ${name}`, async (t) => {
    const app = await DispatcherApp.open(t)
    app.t3.agents.addTurn(DISPATCHER, usage)
    for (const message of await sendEachKind(app)) {
      const lines = message.split('\n')
      assert.match(lines.pop()!, /^Reference: kb-[0-9a-f]{12}$/)
      assert.equal(lines.pop(), line)
      assert.equal(message.split('hand-over').length, line === LAST_LINE ? 1 : 2)
    }
    assert.deepEqual(app.messages(CHAT), [])
  })
}

test('the limit comes from the config', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.app.config.dispatcherMaxTokens = 200_000
  for (const [usedTokens, line] of [[199_999, LAST_LINE], [200_000, full('200k')]] as const) {
    app.t3.agents.addTurn(DISPATCHER, { usedTokens, maxTokens: 1_000_000 })
    app.world.create('Fix the login')
    await app.world.deliver()
    assert.equal(app.messages().at(-1)!.split('\n').at(-2), line)
  }
})

test('a chat with a large context does not hear of a handover', async (t) => {
  const app = await DispatcherApp.open(t)
  app.remove()
  app.t3.agents.addTurn(CHAT, { usedTokens: 500_000, maxTokens: 1_000_000 })
  app.world.create('For the chat')
  await app.world.deliver()
  const [message] = app.messages(CHAT)
  assert.ok(message!.includes(`\n${CHAT_LINE}\nReference: `))
  assert.doesNotMatch(message!, /hand-over/)
})

test('only the present dispatcher can hand over, and a second time changes nothing', async (t) => {
  const board = await dispatcherBoard(t)
  addDispatcherThread(board.t3, 'other')
  await replaceDispatcher(board, 'second')
  assert.equal((await handOverRaw(board, null)).status, 400)
  for (const thread of [CHAT, 'other', DISPATCHER]) {
    assert.deepEqual(refusal(await handOverRaw(board, thread)), [403, 'Only the dispatcher of Demo can hand over.'], thread)
  }
  const bringBack = hideT3(board)
  assert.deepEqual(refusal(await handOverRaw(board, 'second')), [503, 'The board cannot read the threads of T3 Code'])
  bringBack()
  assert.equal((await readDispatcher(board)).handedOverAt, null)

  const read = (response: Response) => JSON.parse(response.body.toString()) as HandOverInfo
  const first = read(await handOverRaw(board, 'second'))
  assert.equal(first.instructions, instructions(`${board.home}/bin/kanban`))
  assert.notEqual(first.handedOverAt, null)
  assert.equal(first.project.dispatcher!.lost, null)
  // Also with an agent that works again.
  board.t3.agents.addRunning({ id: 'late', parent: 'second' }, minutesAgo(1))
  await sleep(20)
  const bringBackAgain = hideT3(board)
  const again = read(await handOverRaw(board, 'second'))
  bringBackAgain()
  assert.deepEqual([again.instructions, again.handedOverAt], [first.instructions, first.handedOverAt])
  await board.agent(CHAT, 'DELETE', '/agent/dispatcher')
  assert.deepEqual(refusal(await handOverRaw(board, 'second')), [403, 'Only the dispatcher of Demo can hand over.'])
})

test('a dispatcher whose agents work or wait cannot hand over', async (t) => {
  const board = await dispatcherBoard(t)
  const { agents } = board.t3
  await replaceDispatcher(board, 'second')
  // An agent of the dispatcher before, and one of the chat.
  agents.addRunning({ id: 'old', parent: DISPATCHER, title: 'Old' }, minutesAgo(1))
  agents.addRunning({ id: 'helper', parent: CHAT, title: 'Helper' }, minutesAgo(1))
  const refused = async (titles: string) => assert.deepEqual(refusal(await handOverRaw(board, 'second')), stillWork(titles), titles)

  const active = agents.addRunning({ id: 'active', parent: 'second', title: 'Active' }, minutesAgo(1))
  await refused('"Active"')
  const below = agents.addRunning({ id: 'below', parent: 'active', title: 'Two levels below' }, minutesAgo(1))
  agents.endRun(active, minutesAgo(0))
  const response = await handOverRaw(board, 'second')
  assert.match(errorOf(response).message, /"Active"/)
  assert.match(errorOf(response).message, /"Two levels below"/)
  // The board does not list an archived agent, but the one below it still works.
  board.t3.endThread('active', 'archived_at')
  await refused('"Two levels below"')
  agents.endRun(below, minutesAgo(0))

  agents.add({ id: 'limited', parent: 'second', title: 'Limited' })
  const limited = agents.addRun('limited', { status: 'failed', startedAt: minutesAgo(5), completedAt: minutesAgo(4) })
  agents.setLimit('limited', limited, minutesAgo(-60))
  await refused('"Limited"')
  agents.setLimit('limited', limited, minutesAgo(1))

  agents.add({ id: 'builds', parent: 'second', title: 'Builds' })
  agents.addRun('builds', { status: 'completed', startedAt: minutesAgo(5), completedAt: minutesAgo(4) })
  agents.setTasks('builds', ['build'], minutesAgo(4))
  await refused('"Builds"')
  agents.setTasks('builds', [], minutesAgo(3))

  // After a week a limit can still end, but T3 Code can have forgotten to close an old task.
  const days = (count: number) => minutesAgo(count * 24 * 60)
  agents.add({ id: 'week', parent: 'second', title: 'Weekly limit' })
  const week = agents.addRun('week', { status: 'failed', startedAt: days(6.1), completedAt: days(6) })
  agents.setTasks('week', ['build'], days(6))
  agents.setLimit('week', week, days(-1))
  await refused('"Weekly limit"')
  agents.setLimit('week', week, minutesAgo(1))
  agents.add({ id: 'ended', parent: 'week', title: 'Ended' })
  agents.addRun('ended', { status: 'completed', startedAt: days(5.1), completedAt: days(5) })

  const request = agents.addRequest('builds')
  await refused('"Builds"')
  agents.closeRequest(request)

  const runs = Array.from({ length: 7 }, (_, number) => agents.addRunning({ id: `many-${number}`, parent: 'second', title: 'Many' }, minutesAgo(1)))
  await refused(`${Array(5).fill('"Many"').join(', ')} and 2 more`)
  for (const run of runs) agents.endRun(run, minutesAgo(0))

  agents.setTasks('second', ['server'], minutesAgo(1))
  assert.deepEqual(refusal(await handOverRaw(board, 'second')), [
    409,
    'You still have a background task. Stop it, or wait for it. Then run this command again.',
  ])
  agents.setTasks('second', [], minutesAgo(0))
  assert.equal((await handOverRaw(board, 'second')).status, 200)
})

test('an agent that starts while the board reads the agents refuses the handover', async (t) => {
  const app = await DispatcherApp.open(t)
  const { t3db } = app.world.app
  const readAgents = t3db.readAgents.bind(t3db)
  t3db.readAgents = (...args) => {
    const agents = readAgents(...args)
    if (!app.t3.agents.has('owner')) app.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, app.world.now())
    return agents
  }
  assert.throws(() => app.handOver(), /These agents still work or wait: "Owner: search"\./)
})

test('a dispatcher cannot hand over while a message is on its way, except if only the user can end that', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.behave({ send: { isHeld: true, fail: 'before' }, turn: { status: 'completed' } })
  const { key } = await board.createTicket('On its way')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  assert.deepEqual(refusal(await handOverRaw(board)), ON_ITS_WAY)
  const bringBack = hideT3(board)
  board.t3.behave({ send: { fail: 'before' }, turn: { status: 'completed' } })
  await board.ticketState(key, 'uncertain')
  bringBack()
  assert.equal((await handOverRaw(board)).status, 200)
  assert.equal((await board.ticket(key)).delivery!.state, 'uncertain')
})

test('a message on its way to another thread does not refuse the handover', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  const { key } = await board.agent<{ key: string }>('worker', 'POST', '/agent/questions', { question: 'Which color?', options: ['Red', 'Blue'] })
  board.t3.behave({ send: { isHeld: true }, turn: { status: 'completed' } })
  await board.web('POST', `/api/questions/${key}/answer`, { option: 0 })
  await waitFor('send', () => board.t3.calls('send').length === 1)
  assert.equal((await handOverRaw(board)).status, 200)
  board.t3.behave({ turn: { status: 'completed' } })
  await board.messages(1, 'worker')
})

test('a comment that T3 Code puts into the queue of a busy dispatcher arrives once before the handover', async (t) => {
  const board = await dispatcherBoard(t)
  const { key } = await board.createTicket('Open', { status: 'backlog' })
  const run = board.t3.agents.addRun(DISPATCHER, { status: 'running', startedAt: minutesAgo(1) })
  board.t3.behave({ turn: { status: 'queued' } })
  await board.comment(key, 'One more thing')
  await board.messages(1, DISPATCHER)
  await waitFor('sent', () => board.row<{ state: string }>('SELECT state FROM messages').state === 'sent')
  assert.deepEqual(refusal(await handOverRaw(board)), ON_ITS_WAY)
  board.t3.agents.endRun(run, minutesAgo(0))
  board.t3.setTurn(DISPATCHER, { status: 'running' })
  assert.equal((await handOverRaw(board)).status, 200)
  await registerSecond(board)
  await board.messages(1, DISPATCHER)
  await board.messages(0, 'second')
  await board.messages(0)
})

/** Without --replace, as the setup of a dispatcher does it. */
async function registerSecond(board: Board): Promise<void> {
  addDispatcherThread(board.t3, 'second')
  assert.equal((await registerRaw(board, 'second')).status, 200)
}

for (const isKilled of [false, true]) {
  test(`what comes during a handover${isKilled ? ' and a crash' : ''} goes once to the next dispatcher`, async (t) => {
    const board = await dispatcherBoard(t, { agentCheckMs: 100, agentQuietMs: 500 })
    const question = await board.agent<{ key: string }>(CHAT, 'POST', '/agent/questions', { question: 'Which color?', options: ['Red', 'Blue'] })
    assert.equal((await handOverRaw(board)).status, 200)
    const { key } = await board.createTicket('Fix the login')
    await board.comment(key, 'Look at this')
    await note(board, 'The release waits')
    await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
    board.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, minutesAgo(23))
    await waitFor('a stall', () => board.row<{ count: number }>('SELECT COUNT(*) AS count FROM agent_stalls').count)
    if (isKilled) {
      await board.kill()
      await board.start()
    }
    await sleep(1000)
    for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
    const { projects, tickets } = await board.state()
    assert.equal(projects.find(({ id }) => id === DEMO)!.dispatcher!.lost, null)
    const { state, reason, error } = tickets.find((ticket) => ticket.key === key)!.delivery!
    assert.deepEqual({ state, reason, error }, { state: 'pending', reason: null, error: null })

    await registerSecond(board)
    const all = (await board.messages(4, 'second')).join('\n')
    for (const part of [`- ${key} Fix the login`, '\nLook at this\n', '\nThe release waits\n', `question ${question.key} on`, '- "Owner: search" shows no activity']) {
      assert.equal(all.split(part).length, 2, part)
    }
    assert.equal((await readDispatcher(board)).handedOverAt, null)
    for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
    assert.deepEqual((await board.notifications()).filter(({ readAt }) => readAt === null), [])
  })
}

const HANDED_OVER = /^The dispatcher of Demo handed over 10 min ago, but no new one started\.\n/

test('a dispatcher with a loss that the chat knows starts again and hands over: one more message', async (t) => {
  const app = await DispatcherApp.open(t)
  app.addTurn('failed')
  await app.pass(10)
  assert.equal(app.messages(CHAT).length, 1)
  app.addTurn('running')
  app.handOver()
  assert.equal(app.loss, null)
  await app.pass(9)
  assert.equal(app.messages(CHAT).length, 1)
  await app.pass(20)
  assert.equal(app.messages(CHAT).length, 2)
  assert.match(app.messages(CHAT)[1]!, HANDED_OVER)
})

test('a loss message that still waits is dropped after the handover', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.addTurn('failed')
  await app.pass(10)
  app.addTurn('running')
  app.handOver()
  app.world.isOnline = true
  await app.pass(9)
  assert.deepEqual(app.messages(CHAT), [])
  await app.pass(1)
  assert.equal(app.messages(CHAT).length, 1)
  assert.match(app.messages(CHAT)[0]!, HANDED_OVER)
})

for (const [name, change] of Object.entries<(app: DispatcherApp) => void>({
  'its last turn fails': (app) => app.addTurn('failed'),
  'its thread is archived': (app) => app.archive(),
  'something wakes it': (app) => app.addTurn('completed'),
})) {
  test(`after the handover ${name}: no other loss, and one message to the chat if no new one registers`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    assert.equal(app.handOver(), instructions('kanban'))
    change(app)
    const key = world.create('Waits')
    app.note('Waits too')
    await app.pass(9)
    assert.equal(app.loss, null)
    assert.deepEqual({ ...app.delivery(key), id: 0 }, { id: 0, state: 'pending', reason: null, error: null })
    assert.deepEqual([app.messages(), app.messages(CHAT)], [[], []])

    await app.pass(1)
    assert.equal(app.loss, 'handed_over')
    assert.equal(app.delivery(key).reason, 'no_dispatcher')
    await app.pass(20)
    const [message, ...others] = app.messages(CHAT)
    assert.deepEqual(others, [])
    assert.equal(
      message!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
      `The dispatcher of Demo handed over 10 min ago, but no new one started.
Thread: ${DISPATCHER}

The board keeps its messages. Start a new dispatcher now, as the skill \`orchestrator\` says.

\`kanban dispatcher remove\` sends the messages of the board to this chat again.

The kanban board sent this message once for this loss. The user did not write it.
End the turn with one short sentence.
Reference: REF`,
    )
    app.register('second', false)
    await app.pass(3)
    assert.equal(app.loss, null)
    assert.deepEqual(app.messages(), [])
    assert.equal(app.messages(CHAT).length, 1)
    const texts = app.messages('second')
    assert.equal(texts.length, 2)
    assert.ok(texts.some((text) => text.includes(`- ${key} Waits`)) && texts.some((text) => text.includes('\nWaits too\n')))
    assert.deepEqual(world.notifications(), [])
  })
}

test('the chat hears of a handover also if the board cannot read the last turn of the dispatcher', async (t) => {
  const app = await DispatcherApp.open(t)
  app.handOver()
  app.t3.agents.run('DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ?', DISPATCHER)
  assert.equal(app.world.app.t3db.lastTurn(DISPATCHER), null)
  await app.pass(9)
  assert.deepEqual(app.messages(CHAT), [])
  await app.pass(15)
  assert.equal(app.messages(CHAT).length, 1)
  assert.match(app.messages(CHAT)[0]!, HANDED_OVER)
  const events = app.world.logs.filter(({ event }) => event.startsWith('dispatcher.') && event !== 'dispatcher.changed')
  assert.deepEqual(events, [{ level: 'info', event: 'dispatcher.handed-over', fields: { thread: DISPATCHER } }])
})

test('an old error and its retry are not shown while a message waits only for the next dispatcher', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  app.t3.behave({ send: { fail: 'before' }, turn: { status: 'completed' } })
  const key = world.create('Waits')
  await world.deliver()
  const { id, error } = app.delivery(key)
  assert.notEqual(error, null)
  app.t3.behave({ turn: { status: 'completed' } })
  app.handOver()
  assert.deepEqual(app.delivery(key), { id, state: 'pending', reason: null, error: null })
  assert.throws(() => retryDelivery(world.app, { type: 'human' }, id), /there is nothing to try again/)
  assert.equal(world.app.db.get<{ error: string }>('SELECT error FROM messages')!.error, error)
  await app.pass(10)
  assert.deepEqual(app.delivery(key), { id, state: 'pending', reason: 'no_dispatcher', error })
})

const bodiesOf = (texts: string[]) => texts.map((text) => text.split('\n\n')[1])

for (const [change, chat] of [['the dispatcher is removed', CHAT], ['the chat changes', 'new-chat']] as const) {
  for (const isDuring of [true, false]) {
    test(`${change} ${isDuring ? 'during' : 'after'} a handover: the chat gets what waits, except for the notes of the chat`, async (t) => {
      const app = await DispatcherApp.open(t)
      const { world } = app
      app.handOver()
      if (!isDuring) app.register('second', false)
      app.note('From the chat')
      app.note('From the one before', DISPATCHER)
      const question = app.answeredQuestion(DISPATCHER, 'Which color?')
      // After the handover the change comes before the first send.
      if (isDuring) await app.pass(1)
      assert.deepEqual(['second', DISPATCHER, CHAT].map((id) => app.messages(id)), [[], [], []])

      if (chat === CHAT) app.remove()
      else world.registerChat(chat)
      assert.throws(() => app.note('Nobody', chat), /Demo has no dispatcher\./)
      app.note('Later', DISPATCHER)
      await app.pass(3)
      const texts = app.messages(chat)
      assert.equal(texts.length, 3)
      assert.ok(texts.some((text) => text.includes(`question ${question} on`) && text.includes('An earlier dispatcher asked this question.')))
      const notes = texts.filter((text) => !text.includes('question'))
      assert.deepEqual(bodiesOf(notes), ['From the one before', 'Later'])
      assert.equal(
        notes[0]!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
        `Message from an earlier dispatcher of Demo, which handed over.\n\nFrom the one before\n\n${CHAT_LINE}\nReference: REF`,
      )
      assert.deepEqual([app.messages(), app.messages('second')], [[], []])

      app.register('third', false)
      await app.pass(1)
      assert.deepEqual(bodiesOf(app.messages('third')), ['From the chat'])
      assert.equal(app.messages(chat).length, 3)
      assert.deepEqual(world.notifications().filter(({ isRead }) => !isRead), [])
    })
  }
}

test('without a chat the notes and the answers of a dispatcher that handed over wait for the next chat', async (t) => {
  const app = await DispatcherApp.open(t)
  const { app: server } = app.world
  app.handOver()
  server.db.tx(() => saveOrchestrator(server, DEMO, null))
  app.note('From the one before', DISPATCHER)
  const question = app.answeredQuestion(DISPATCHER, 'Which color?')
  await app.pass(2)
  assert.deepEqual(app.messages(), [])
  const { state, reason } = deliveryOfQuestion(server, Number(question.slice(2)))!
  assert.deepEqual({ state, reason }, { state: 'pending', reason: 'no_orchestrator' })
  app.world.registerChat('new-chat')
  await app.pass(2)
  assert.equal(app.messages('new-chat').length, 2)
  assert.deepEqual([app.messages(), app.messages(CHAT)], [[], []])
})

test('the board state changes at the moment when the chat hears of the handover', async (t) => {
  const board = await dispatcherBoard(t, { agentCheckMs: 100, dispatcherLostMs: 1000 })
  assert.equal((await handOverRaw(board)).status, 200)
  const { key } = await board.createTicket('Waits')
  await board.ticketDelivery(key, 'the reason', ({ reason }) => reason === 'no_dispatcher')
  const { dispatcher } = (await board.state()).projects.find(({ id }) => id === DEMO)!
  assert.equal(dispatcher!.lost!.reason, 'handed_over')
  assert.equal((await board.messages(1)).length, 1)
})

test('two that start at the same time: only the first one registers', async (t) => {
  const app = await DispatcherApp.open(t)
  addDispatcherThread(app.t3, 'third')
  assert.throws(() => app.register('second', false), /Demo already has a dispatcher: .*Use --replace only if this agent takes over\./)
  app.handOver()
  app.register('second', false)
  assert.throws(() => app.register('third', false), /Demo already has a dispatcher: /)
  assert.throws(() => app.register(DISPATCHER, false), /Demo already has a dispatcher: /)
  assert.equal(app.project.dispatcher!.id, 'second')
  app.register('third', true)
  assert.equal(app.project.dispatcher!.id, 'third')
})

test('a dispatcher that handed over passes on what woke it, before and after the next one registers', async (t) => {
  const app = await DispatcherApp.open(t)
  const forbidden = /Only the orchestrator chat of Demo can send a message to the dispatcher\./
  assert.throws(() => app.note('Too early', DISPATCHER), forbidden)
  app.register('second')
  // It was replaced and did not hand over.
  assert.throws(() => app.note('No', DISPATCHER), forbidden)
  app.handOver('second')
  app.note('From the chat')
  app.note('The search is done.\n\nMerge it.', 'second')
  await app.pass(1)
  app.register('third', false)
  app.note('One more', 'second')
  await app.world.deliver()
  const texts = app.messages('third')
  assert.deepEqual(texts.map((text) => text.split('\n\n')[1]), ['From the chat', 'The search is done.', 'One more'])
  assert.equal(
    texts[1]!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
    `Message from the dispatcher before you, which handed over.

The search is done.

Merge it.

${LAST_LINE}
Reference: REF`,
  )
  const { messages } = app.note('Last', CHAT)
  assert.deepEqual(messages.map(({ body }) => body), ['From the chat', 'Last'])
  assert.throws(() => app.note('No', DISPATCHER), forbidden)
  app.remove()
  // One that registers again is no earlier one any more.
  app.register('second')
  assert.throws(() => app.note('No', 'second'), forbidden)
})

test('the texts of the command during a handover', async (t) => {
  const board = await dispatcherBoard(t)
  const run = async (args: string[], thread: string = CHAT) => {
    const { code, stdout, stderr } = await runCli(board.home, [...args, '--project', 'DEMO'], { thread })
    return code === 0 ? stdout.trimEnd() : `${code} ${stderr.trimEnd()}`
  }
  assert.match(await run(['dispatcher', 'hand-over']), /Only the dispatcher of Demo can hand over\./)
  assert.equal(await run(['dispatcher', 'hand-over'], DISPATCHER), instructions(`${board.home}/bin/kanban`))
  const { handedOverAt, project } = await readDispatcher(board)
  assert.equal(
    await run(['dispatcher']),
    `Dispatcher of Demo: Dispatcher  ${project.dispatcher!.link}  handed over at ${localTime(new Date(handedOverAt!))}, the next one is not registered yet`,
  )
  const kept = 'The dispatcher handed over. The board keeps the message for the next one.'
  assert.equal(await run(['dispatcher', 'send', 'From the chat']), kept)
  assert.equal(await run(['dispatcher', 'send', 'From the one before'], DISPATCHER), kept)
  await registerSecond(board)
  await board.messages(2, 'second')
  assert.equal(await run(['dispatcher', 'send', 'Again'], DISPATCHER), 'The board sends it to the dispatcher.')
  await run(['dispatcher', 'remove'])
  assert.equal(await run(['dispatcher', 'send', 'For the chat'], DISPATCHER), 'The board sends it to the orchestrator chat.')
  assert.match(await run(['dispatcher', 'send', 'From the chat']), /Demo has no dispatcher\./)
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: null })
  assert.equal(
    await run(['dispatcher', 'send', 'For the next chat'], DISPATCHER),
    'Demo has no orchestrator chat. The board keeps the message for the next one.',
  )
})

/* The offer. */

const OFFER =
  'Handle this message as usual. Also, the user wants that a dispatcher takes the messages of the board from now on, so that this chat is only for talks with the user. If you have not started one yet, set it up in this turn, as the section "Dispatcher" of the skill `orchestrator` says.'
const offers = (texts: string[]) => texts.map((text) => text.includes(OFFER))

/** A chat of a project that never had a dispatcher. */
async function offerApp(t: Parameters<typeof DispatcherApp.open>[0]): Promise<DispatcherApp> {
  const app = await DispatcherApp.open(t)
  app.remove()
  app.world.app.db.run('DELETE FROM dispatchers')
  app.world.app.config.dispatcher = 'offer'
  return app
}

test('with the offer each message to a chat asks for a dispatcher, and no message goes out only for that', async (t) => {
  const app = await offerApp(t)
  const { world } = app
  await app.pass(5)
  assert.deepEqual(app.messages(CHAT), [])
  const key = world.create('Fix the login')
  await world.deliver()
  assert.equal(
    app.messages(CHAT)[0]!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
    `New on the kanban board of Demo.

Tickets in Todo:
- ${key} Fix the login

Read a ticket with \`kanban show <KEY>\`. The kanban board sent this message for the user.

${OFFER}

${CHAT_LINE}
Reference: REF`,
  )
  app.answeredQuestion(CHAT, 'Which color?')
  await world.deliver()
  app.t3.agents.addRunning({ id: 'owner', parent: CHAT, title: 'Owner: search' }, world.now())
  await app.pass(20)
  assert.deepEqual(offers(app.messages(CHAT)), [true, true, true])
  for (const message of app.messages(CHAT)) assert.ok(message.includes(`\n\n${OFFER}\n\n${CHAT_LINE}\nReference: kb-`))
  // Another agent is no chat.
  app.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  app.answeredQuestion('worker', 'Which size?')
  await world.deliver()
  assert.deepEqual(offers(app.messages('worker')), [false])

  world.app.config.dispatcher = 'off'
  world.create('Without')
  await world.deliver()
  assert.deepEqual(offers(app.messages(CHAT)), [true, true, true, false])
})

test('a project that has or had a dispatcher gets no offer', async (t) => {
  const app = await offerApp(t)
  app.register()
  app.world.create('For the dispatcher')
  await app.world.deliver()
  assert.deepEqual(offers(app.messages()), [false])
  app.archive()
  await app.pass(11)
  app.remove()
  app.world.create('For the chat')
  app.answeredQuestion(CHAT, 'Which color?')
  await app.world.deliver()
  // The loss, the ticket and the answer.
  assert.deepEqual(offers(app.messages(CHAT)), [false, false, false])
})

for (const withDispatcher of [DEMO, GARDEN]) {
  test(`the offer in an answer about another project counts for the chat, with a former dispatcher of ${withDispatcher}`, async (t) => {
    const app = await offerApp(t)
    const { app: server } = app.world
    server.db.run("INSERT INTO dispatchers (thread_id, project_id, buffers_json, registered_at) VALUES ('old', ?, '[]', '')", withDispatcher)
    const ticketKey = app.world.create('Seeds', { projectId: GARDEN, status: 'backlog' })
    app.answeredQuestion(CHAT, 'Which color?', ticketKey)
    const saved = () => server.db.get<{ state: string; project_id: string }>('SELECT state, project_id FROM messages')!
    await until('the answer', () => saved().state === 'sent')
    assert.equal(saved().project_id, GARDEN)
    assert.deepEqual(offers(app.messages(CHAT)), [withDispatcher === GARDEN])
  })
}

test('the first message of a new chat has no offer, the next one has it', async (t) => {
  const app = await offerApp(t)
  const { world } = app
  app.t3.allowStart()
  app.archive(CHAT)
  world.scheduled('Due')
  world.advance(MINUTE)
  await app.pass(3)
  assert.equal(world.starts, 1)
  assert.deepEqual(offers(app.messages(world.chat()!)), [false, true])
})

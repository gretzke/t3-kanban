import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { saveOrchestrator } from '../src/server/orchestrator.ts'
import { deliveryOfQuestion, refreshChats } from '../src/server/outbox.ts'
import type { DispatcherInfo, OrchestratorInfo, Question } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { DISPATCHER, DispatcherApp, dispatcherBoard, note, readDispatcher } from './dispatcher-app.ts'
import { minutesAgo } from './fake-agents.ts'
import { Board, CHAT, DEMO, settle, waitFor } from './harness.ts'
import { until } from './schedule-app.ts'

/** A settled chat stops its dispatcher too. An archived one does not. */

const SETTLED = 'The orchestrator chat is settled in T3 Code.'
const SHORT = { agentCheckMs: 100, agentQuietMs: 500, agentStartMs: 500, dispatcherLostMs: 1000 }
const isSettled = (board: Board) =>
  waitFor('the settled chat', async () => (await readDispatcher(board)).project.inactiveOrchestrator?.reason === 'settled')

test('with a settled chat the board keeps the messages of the dispatcher, and each goes out once after the reopen', async (t) => {
  const board = await dispatcherBoard(t, SHORT)
  const ask = async (thread: string) =>
    (await board.agent<Question>(thread, 'POST', '/agent/questions', { question: `From ${thread}?`, options: ['Red', 'Blue'] })).key
  const answer = (key: string) => board.web('POST', `/api/questions/${key}/answer`, { option: 0 })
  board.t3.addAgentThread({ id: 'owner', parent: DISPATCHER, projectId: DEMO, title: 'Owner' })
  const questions = [await ask(CHAT), await ask(DISPATCHER)]
  const ofOwner = await ask('owner')
  // The stall is there before the user settles the chat.
  board.t3.setPending(DISPATCHER, true)
  board.t3.agents.addRunning({ id: 'hangs', parent: DISPATCHER, title: 'Owner: search' }, minutesAgo(23))
  await waitFor('the stall', () => board.row<{ waits: number } | undefined>('SELECT waits_for_input AS waits FROM messages')?.waits)
  board.t3.settle(CHAT)
  await isSettled(board)
  board.t3.setPending(DISPATCHER, false)

  const { key } = await board.createTicket('Waits')
  const { key: due } = await board.createTicket('Due', { status: 'backlog', startAt: new Date(Date.now() + 300).toISOString() })
  await note(board, 'A decision of the user')
  for (const question of questions) await answer(question)
  await answer(ofOwner)
  await board.messages(1, 'owner')
  await board.ticketWhere(due, 'is due', ({ status }) => status === 'todo')
  await sleep(1500)
  for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
  for (const delivery of [(await board.ticket(key)).delivery, (await board.ticket(due)).delivery, (await board.question(questions[1]!)).delivery]) {
    const { state, reason, error } = delivery!
    assert.deepEqual([state, reason, error], ['pending', 'no_orchestrator', SETTLED])
  }
  assert.equal((await readDispatcher(board)).project.dispatcher!.lost, null)
  assert.deepEqual(await board.notifications(), [])

  board.t3.settle(CHAT, false)
  const text = (await board.messages(6, DISPATCHER)).join('\n')
  const parts = [`- ${key} Waits`, `- ${due} Due`, 'A decision of the user', '- "Owner: search" shows', `From ${CHAT}?`, `From ${DISPATCHER}?`]
  for (const part of parts) assert.equal(text.split(part).length, 2, part)
  await board.messages(0)
  await board.messages(1, 'owner')
})

test('a dispatcher that is lost while the chat is settled: no loss is shown, and the chat hears of it once after the reopen', async (t) => {
  const board = await dispatcherBoard(t, SHORT)
  board.t3.settle(CHAT)
  await isSettled(board)
  board.t3.endThread(DISPATCHER, 'archived_at')
  await sleep(2500)
  const { project } = await readDispatcher(board)
  assert.deepEqual([project.dispatcher!.lost, project.inactiveOrchestrator!.reason], [null, 'settled'])
  await board.messages(0)
  board.t3.settle(CHAT, false)
  assert.match((await board.messages(1))[0]!, /^The dispatcher of Demo is archived or deleted\.\n/)
  assert.equal((await readDispatcher(board)).project.dispatcher!.lost!.reason, 'gone')
  await sleep(1500)
  await board.messages(1)
})

test('a dispatcher with an archived chat still gets the messages', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.endThread(CHAT, 'archived_at')
  await waitFor('the archived chat', async () => (await readDispatcher(board)).project.inactiveOrchestrator?.reason === 'gone')
  const { key } = await board.createTicket('Goes on')
  await board.ticketState(key, 'sent')
  await board.messages(1, DISPATCHER)
  await board.messages(0)
})

test('the texts of the command with a settled and an archived chat', async (t) => {
  const board = await dispatcherBoard(t)
  const run = async (args: string[], thread = CHAT) => {
    const { code, stdout, stderr } = await runCli(board.home, args, { thread })
    assert.equal(code, 0, stderr)
    return stdout.trimEnd()
  }
  const linkOf = (id: string) => `https://app.example.com/threads/${id}`
  const none = 'Demo has no orchestrator chat. Only the user makes a chat the orchestrator.'
  const dispatcher = `Dispatcher of Demo: Dispatcher  ${linkOf(DISPATCHER)}`
  // The command looks at the state itself.
  board.t3.settle(CHAT)
  const line = (note = '') =>
    `The registered chat is settled in T3 Code: Orchestrator  ${linkOf(CHAT)}${note}. It is the orchestrator again when the user reopens it.`
  assert.equal(await run(['orchestrator']), `${none}\n${line('  (this chat)')}\n${dispatcher}`)
  assert.equal(await run(['orchestrator'], DISPATCHER), `${none}\n${line()}\n${dispatcher}`)
  assert.equal(await run(['orchestrator', 'register']), `${none}\n${line('  (this chat)')}\n${dispatcher}`)
  assert.equal(await run(['dispatcher']), `${dispatcher}\n${SETTLED} The board keeps all messages until the user reopens it.`)
  assert.equal(await run(['dispatcher', 'send', 'Later']), `${SETTLED} The board keeps the message until the user reopens it.`)
  await board.messages(0, DISPATCHER)

  board.t3.settle(CHAT, false)
  await board.messages(1, DISPATCHER)
  board.t3.endThread(CHAT, 'archived_at')
  assert.equal(
    await run(['orchestrator'], DISPATCHER),
    `${none}\nThe registered chat is archived or deleted in T3 Code: Orchestrator  ${linkOf(CHAT)}.\n${dispatcher}`,
  )
  assert.equal(await run(['dispatcher'], DISPATCHER), `${dispatcher}  (this thread)\n\nLast messages of the orchestrator chat:\n${await lastNote(board)}`)
})

test('the texts of the command without a dispatcher do not say that a settled or archived chat gets messages', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const head = async () => (await runCli(board.home, ['dispatcher'], { thread: CHAT })).stdout.trimEnd()
  assert.equal(await head(), 'Demo has no dispatcher. The messages of the board go to the orchestrator chat.')
  board.t3.settle(CHAT)
  assert.equal(await head(), `Demo has no dispatcher.\n${SETTLED} The board keeps all messages until the user reopens it.`)
  board.t3.endThread(CHAT, 'archived_at')
  assert.equal(await head(), 'Demo has no dispatcher.')
})

async function lastNote(board: Board): Promise<string> {
  const { stdout } = await runCli(board.home, ['dispatcher', '--json'], { thread: DISPATCHER })
  const { messages } = JSON.parse(stdout) as DispatcherInfo
  assert.equal(messages.length, 1)
  assert.equal(messages[0]!.state, 'sent')
  return (await runCli(board.home, ['dispatcher'], { thread: DISPATCHER })).stdout.trimEnd().split('\n').slice(-2).join('\n')
}

/* The rule for answers. */

type ChatStates = 'live' | 'settled' | 'archived'
const NOBODY = null

interface Row {
  asker: string
  prepare(app: DispatcherApp): void
  expected: Record<ChatStates, string | null>
}

/** Changes the registered chat without the check of its state. */
const register = (app: DispatcherApp, id: string | null) =>
  app.world.app.db.tx(() => saveOrchestrator(app.world.app, DEMO, id))
const addChat = (app: DispatcherApp, id: string) => app.t3.addThread({ id, projectId: DEMO, title: id })
/** The chat before the registered one. */
function replaceFormer(app: DispatcherApp, wasSettled: boolean): void {
  addChat(app, 'former')
  register(app, 'former')
  if (wasSettled) app.t3.settle('former')
  refreshChats(app.world.app)
  register(app, CHAT)
}
const hide = (app: DispatcherApp) => app.world.app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)

const ANSWERS: Record<string, Row> = {
  'the registered chat': {
    asker: CHAT,
    prepare: (app) => app.remove(),
    expected: { live: CHAT, settled: NOBODY, archived: NOBODY },
  },
  'the registered chat with a dispatcher': {
    asker: CHAT,
    prepare: () => {},
    expected: { live: DISPATCHER, settled: NOBODY, archived: DISPATCHER },
  },
  'a chat that was replaced while it was settled': {
    asker: 'former',
    prepare: (app) => replaceFormer(app, true),
    expected: { live: CHAT, settled: NOBODY, archived: 'former' },
  },
  'a chat that was replaced while it was live': {
    asker: 'former',
    prepare: (app) => replaceFormer(app, false),
    expected: { live: CHAT, settled: NOBODY, archived: 'former' },
  },
  'a chat that was replaced, now with a dispatcher': {
    asker: 'former',
    prepare: (app) => {
      replaceFormer(app, false)
      app.register('second')
    },
    expected: { live: 'second', settled: NOBODY, archived: 'second' },
  },
  'the present dispatcher': {
    asker: DISPATCHER,
    prepare: () => {},
    expected: { live: DISPATCHER, settled: NOBODY, archived: DISPATCHER },
  },
  'a former dispatcher, and none now': {
    asker: DISPATCHER,
    prepare: (app) => app.remove(),
    expected: { live: CHAT, settled: NOBODY, archived: DISPATCHER },
  },
  'a former dispatcher, and another one now': {
    asker: DISPATCHER,
    prepare: (app) => app.register('second'),
    expected: { live: 'second', settled: NOBODY, archived: 'second' },
  },
  'a former dispatcher that handed over, and none now': {
    asker: DISPATCHER,
    prepare: (app) => {
      app.handOver()
      app.remove()
    },
    expected: { live: CHAT, settled: NOBODY, archived: NOBODY },
  },
  'an owner agent': {
    asker: 'owner',
    prepare: (app) => app.t3.addAgentThread({ id: 'owner', parent: DISPATCHER, projectId: DEMO }),
    expected: { live: 'owner', settled: 'owner', archived: 'owner' },
  },
  'the registered chat of a hidden project': {
    asker: CHAT,
    prepare: (app) => {
      app.remove()
      hide(app)
    },
    expected: { live: CHAT, settled: NOBODY, archived: NOBODY },
  },
  'the registered chat of a hidden project with a dispatcher': {
    asker: CHAT,
    prepare: hide,
    expected: { live: CHAT, settled: NOBODY, archived: NOBODY },
  },
  'the dispatcher of a hidden project': {
    asker: DISPATCHER,
    prepare: hide,
    expected: { live: DISPATCHER, settled: NOBODY, archived: DISPATCHER },
  },
  'a former chat of a hidden project': {
    asker: 'former',
    prepare: (app) => {
      replaceFormer(app, false)
      hide(app)
    },
    expected: { live: 'former', settled: NOBODY, archived: 'former' },
  },
}

for (const [name, { asker, prepare, expected }] of Object.entries(ANSWERS)) {
  test(`the answer to ${name}`, async (t) => {
    for (const state of ['live', 'settled', 'archived'] as const) {
      await t.test(`with a chat that is ${state}`, async (t) => {
        const app = await DispatcherApp.open(t)
        prepare(app)
        if (state === 'settled') app.t3.settle(CHAT)
        if (state === 'archived') app.t3.endThread(CHAT, 'archived_at')
        refreshChats(app.world.app)
        await expectAnswer(app, asker, expected[state])
        const { reason, error } = deliveryOfQuestion(app.world.app, 1)!
        const errors = { live: null, settled: SETTLED, archived: 'The orchestrator chat is archived or deleted.' }
        if (expected[state] === NOBODY) assert.deepEqual([reason, error], ['no_orchestrator', errors[state]])
      })
    }
  })
}

/** Exactly one message, and only to this thread. Null: it waits. */
async function expectAnswer(app: DispatcherApp, asker: string, receiver: string | null): Promise<void> {
  app.answeredQuestion(asker, 'Which color?')
  const threads = [CHAT, DISPATCHER, 'former', 'second', 'owner']
  const received = () => threads.flatMap((id) => app.t3.messages(id).map(() => id))
  await app.world.deliver()
  if (receiver !== null) await until('the answer', () => received().length > 0)
  else await sleep(200)
  await app.world.deliver()
  assert.deepEqual(received(), receiver === null ? [] : [receiver])
}

test('the answer to a chat that was cleared goes to it, and to the next chat when there is one', async (t) => {
  const app = await DispatcherApp.open(t)
  app.remove()
  register(app, null)
  await expectAnswer(app, CHAT, CHAT)
  addChat(app, 'second')
  register(app, 'second')
  app.answeredQuestion(CHAT, 'Which size?')
  await until('the answer', () => app.t3.messages('second').length === 1)
  await app.world.deliver()
  assert.match(app.t3.messages('second')[0]!, /^The user answered question Q-2 on the kanban board\.\n\nAn earlier orchestrator chat asked this question\.\n/)
  assert.equal(app.t3.messages(CHAT).length, 1)
})

test('the user settles chat A, chooses chat B and answers a question of A: B gets it, and A stays settled', async (t) => {
  const board = await dispatcherBoard(t)
  const { key } = await board.agent<Question>(CHAT, 'POST', '/agent/questions', { question: 'Ok?', options: ['Yes', 'No'] })
  board.t3.settle(CHAT)
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: 'second' })
  await board.web('POST', `/api/questions/${key}/answer`, { option: 0 })
  await board.messages(1, 'second')
  await settle()
  for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
  const info = await board.agent<OrchestratorInfo>('second', 'GET', '/agent/orchestrator')
  assert.deepEqual([info.orchestrator!.id, info.isThisThread, info.project.dispatcher], ['second', true, null])
})

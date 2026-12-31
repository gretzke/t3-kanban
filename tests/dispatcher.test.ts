import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentList, OrchestratorInfo, StandingDetail } from '../src/shared/types.ts'
import { localTime } from '../src/shared/time.ts'
import { runCli } from './cli-runner.ts'
import {
  addDispatcherThread,
  DISPATCHER,
  dispatcherBoard,
  note,
  readDispatcher,
  registerRaw,
  replaceDispatcher,
} from './dispatcher-app.ts'
import { minutesAgo } from './fake-agents.ts'
import { Board, CHAT, DEMO, errorOf, waitFor, type Response } from './harness.ts'
import { hideT3 } from './watch-board.ts'

const refusal = (response: Response) => [response.status, errorOf(response).message]
const linkOf = (id: string) => `https://app.example.com/threads/${id}`
const OUTSIDE = 'Only an agent below the orchestrator chat of Demo can be its dispatcher.'

/** The board asks T3 Code for the link after the registration. */
const withLink = (board: Board) =>
  waitFor('the link', async () => {
    const info = await readDispatcher(board, DISPATCHER)
    return info.project.dispatcher!.link === null ? null : info
  })

test('only an agent below a buffer below the chat can register', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Orchestrator' })
  board.t3.addThread({ id: 'other-chat', projectId: DEMO, title: 'Other' })
  addDispatcherThread(board.t3)
  addDispatcherThread(board.t3, 'other-dispatcher', 'other-chat')
  board.t3.agents.add({ id: 'fork', parent: `buffer-of-${DISPATCHER}`, relationship: 'fork' })
  assert.deepEqual(refusal(await registerRaw(board, DISPATCHER)), [
    409,
    'Demo has no orchestrator chat. Only the user makes a chat the orchestrator.',
  ])
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: CHAT })
  assert.equal((await registerRaw(board, null)).status, 400)
  for (const thread of [CHAT, 'other-chat', 'other-dispatcher', 'fork', 'unknown']) {
    assert.deepEqual(refusal(await registerRaw(board, thread)), [403, OUTSIDE], thread)
  }
  assert.deepEqual(refusal(await registerRaw(board, `buffer-of-${DISPATCHER}`)), [
    403,
    'This agent is directly below the orchestrator chat, so each of its turns would wake that chat. Start the dispatcher through a buffer agent.',
  ])
  const bringBack = hideT3(board)
  assert.deepEqual(refusal(await registerRaw(board, DISPATCHER)), [503, 'The board cannot read the threads of T3 Code'])
  bringBack()
  assert.equal((await readDispatcher(board)).project.dispatcher, null)

  assert.equal((await registerRaw(board, DISPATCHER)).status, 200)
  const info = await withLink(board)
  assert.deepEqual(info.project.dispatcher, { id: DISPATCHER, link: linkOf(DISPATCHER), title: 'Dispatcher', lost: null })
  assert.equal(info.isThisThread, true)
  assert.equal((await readDispatcher(board, CHAT)).isThisThread, false)
})

test('a second dispatcher needs replace, also if the first is lost, and gets the last 10 notes', async (t) => {
  const board = await dispatcherBoard(t)
  assert.equal((await registerRaw(board, DISPATCHER)).status, 200)
  for (let number = 1; number <= 11; number++) await note(board, `Note ${number}`)
  await board.messages(11, DISPATCHER)
  addDispatcherThread(board.t3, 'second')
  const refused = [
    409,
    `Demo already has a dispatcher: ${linkOf(DISPATCHER)}. Use --replace only if this agent takes over.`,
  ]
  assert.deepEqual(refusal(await registerRaw(board, 'second')), refused)
  board.t3.endThread(DISPATCHER, 'archived_at')
  await note(board, 'Note 12')
  await waitFor('a loss', async () => (await readDispatcher(board)).project.dispatcher!.lost)
  assert.deepEqual(refusal(await registerRaw(board, 'second')), refused)

  const response = await registerRaw(board, 'second', { replace: true })
  const { project, messages } = JSON.parse(response.body.toString())
  assert.equal(project.dispatcher.id, 'second')
  assert.equal(project.dispatcher.lost, null)
  assert.deepEqual(messages.map(({ body }: { body: string }) => body), Array.from({ length: 10 }, (_, index) => `Note ${index + 3}`))
  assert.deepEqual(messages.map(({ arrivedAt }: { arrivedAt: string | null }) => arrivedAt !== null), [...Array(9).fill(true), false])
  assert.match((await board.messages(1, 'second'))[0]!, /\n\nNote 12\n\n/)
  await board.messages(0)
})

test('only the chat or the dispatcher can remove it, and only the chat can send to it', async (t) => {
  const board = await dispatcherBoard(t)
  addDispatcherThread(board.t3, 'second')
  const remove = (thread: string) => board.agentRaw(thread, 'DELETE', '/agent/dispatcher')
  const send = (thread: string, body: object = { body: 'Hello' }) =>
    board.agentRaw(thread, 'POST', '/agent/dispatcher/messages', body)
  assert.deepEqual(refusal(await remove('second')), [
    403,
    'Only the orchestrator chat or the dispatcher of Demo can remove the dispatcher.',
  ])
  for (const thread of [DISPATCHER, 'second']) {
    assert.deepEqual(refusal(await send(thread)), [
      403,
      'Only the orchestrator chat of Demo can send a message to the dispatcher.',
    ])
  }
  for (const body of [{}, { body: ' ' }, { body: 'x'.repeat(200_000) }]) assert.equal((await send(CHAT, body)).status, 400)

  for (const thread of [CHAT, DISPATCHER]) {
    assert.equal((await registerRaw(board, DISPATCHER)).status, 200)
    assert.equal((await remove(thread)).status, 200)
    assert.equal((await readDispatcher(board)).project.dispatcher, null)
  }
  for (const action of [remove, send]) assert.deepEqual(refusal(await action(CHAT)), [409, 'Demo has no dispatcher.'])
  await board.createTicket('Now for the chat')
  await board.messages(1)
  await board.messages(0, DISPATCHER)
})

test('the dispatcher can do on the socket what the chat can do, and it has no control of the user', async (t) => {
  const board = await dispatcherBoard(t)
  const script = '#!/bin/sh\nexit 0\n'
  const draft = { name: 'Watch the shop', instructions: 'Do it.', check: { kind: 'script', script } }
  /** Each request with its status, on tickets and tasks of the thread itself. */
  const results = async (thread: string, number: number) => {
    const { key } = await board.createTicket(`Work ${number}`, { status: 'backlog' })
    const requests: [string, string, object?][] = [
      ['GET', '/agent/tickets'],
      ['GET', `/agent/tickets/${key}`],
      ['GET', '/agent/agents'],
      ['GET', '/agent/orchestrator'],
      ['GET', '/agent/dispatcher'],
      ['POST', '/agent/tickets', { title: 'New', status: 'todo' }],
      ['POST', `/agent/tickets/${key}/claim`],
      ['PATCH', `/agent/tickets/${key}`, { title: 'Renamed', priority: 'urgent' }],
      ['POST', `/agent/tickets/${key}/comments`, { body: 'Done' }],
      ['POST', `/agent/tickets/${key}/move`, { status: 'done' }],
      ['POST', `/agent/tickets/${key}/archive`],
      ['POST', `/agent/tickets/${key}/restore`],
      ['POST', '/agent/questions', { question: 'Which?', options: ['A', 'B'] }],
      ['POST', `/agent/questions/Q-${number}/answer`, { option: 0 }],
      ['POST', `/agent/questions/Q-${number}/withdraw`],
      ['POST', '/agent/standing', draft],
      ['GET', `/agent/standing/S-${number}`],
      ['POST', `/agent/standing/S-${number}/start`, { version: 1 }],
      ['POST', `/agent/standing/S-${number}/approve`, { version: 1 }],
      ['POST', `/agent/standing/S-${number}/run`],
      ['POST', '/agent/deliveries/1/retry'],
      ['POST', '/agent/notifications/read'],
      ['PUT', `/agent/projects/${DEMO}/orchestrator`, { threadId: thread }],
    ]
    const statuses: string[] = []
    for (const [method, path, body] of requests) {
      const { status } = await board.agentRaw(thread, method, path, body)
      statuses.push(`${method} ${path.replaceAll(key, 'KEY').replace(/([QS])-\d/, '$1-N')} ${status}`)
    }
    return statuses
  }
  const ofChat = await results(CHAT, 1)
  assert.deepEqual(await results(DISPATCHER, 2), ofChat)
  const refused = ofChat.filter((line) => !/ 20\d$/.test(line))
  assert.deepEqual(refused, [
    'POST /agent/questions/Q-N/answer 404',
    'POST /agent/standing/S-N/start 404',
    'POST /agent/standing/S-N/approve 404',
    'POST /agent/standing/S-N/run 409',
    'POST /agent/deliveries/1/retry 404',
    'POST /agent/notifications/read 404',
    `PUT /agent/projects/${DEMO}/orchestrator 404`,
  ])
  const task = await board.web<StandingDetail>('GET', '/api/standing/S-2')
  assert.equal(task.state, 'draft')
  assert.equal((await board.agentRaw(DISPATCHER, 'POST', '/agent/orchestrator', { replace: true })).status, 403)
})

test('another chat ends the dispatcher, and the same chat keeps it', async (t) => {
  const board = await dispatcherBoard(t)
  const choose = (threadId: string) => board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId })
  const registerChat = (thread: string) => board.agent(thread, 'POST', '/agent/orchestrator', { replace: true })
  board.t3.setPending(DISPATCHER, true)
  const { key } = await board.createTicket('Waits')
  await board.ticketDelivery(key, 'waits', ({ reason }) => reason === 'thread_input')
  await note(board, 'Waits too')
  await choose(CHAT)
  await registerChat(CHAT)
  assert.equal((await readDispatcher(board)).project.dispatcher!.id, DISPATCHER)

  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  await choose('second')
  assert.equal((await readDispatcher(board)).project.dispatcher, null)
  assert.match((await board.messages(1, 'second'))[0]!, new RegExp(`- ${key} Waits`))
  assert.equal((await readDispatcher(board)).messages[0]!.state, 'pending')

  await replaceDispatcher(board, 'third', 'second')
  assert.match((await board.messages(1, 'third'))[0]!, /Waits too/)
  await registerChat(CHAT)
  assert.equal((await readDispatcher(board)).project.dispatcher, null)
  board.t3.setPending(DISPATCHER, false)
  for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
})

test('the texts of the command', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const run = async (args: string[], thread: string = CHAT, input?: string) => {
    const { code, stdout, stderr } = await runCli(board.home, [...args, '--project', 'DEMO'], { thread, ...(input ? { input } : {}) })
    return code === 0 ? stdout.trimEnd() : `${code} ${stderr.trimEnd()}`
  }
  const chatLine = `Orchestrator chat of Demo: Orchestrator  ${linkOf(CHAT)}  (this chat)`
  assert.equal(await run(['dispatcher']), 'Demo has no dispatcher. The messages of the board go to the orchestrator chat.')
  assert.equal(await run(['orchestrator']), chatLine)
  addDispatcherThread(board.t3)
  board.t3.behave({ turn: { status: 'completed' } })
  const line = `Dispatcher of Demo: Dispatcher  ${linkOf(DISPATCHER)}`
  assert.equal(await run(['dispatcher', 'register'], DISPATCHER), `Dispatcher of Demo: ${DISPATCHER}  (this thread)`)
  await withLink(board)
  assert.equal(await run(['dispatcher', 'register'], DISPATCHER), `${line}  (this thread)`)
  assert.equal(await run(['dispatcher']), line)
  assert.equal(await run(['orchestrator']), `${chatLine}\n${line}`)

  assert.equal(await run(['dispatcher', 'send', 'First']), 'The board sends it to the dispatcher.')
  await board.messages(1, DISPATCHER)
  board.t3.endThread(DISPATCHER, 'archived_at')
  await run(['dispatcher', 'send', '-'], CHAT, 'Second\nwith two lines\n')
  const { lost } = await waitFor('a loss', async () => {
    const { dispatcher } = (await readDispatcher(board)).project
    return dispatcher!.lost ? dispatcher : null
  })
  assert.equal(
    await run(['dispatcher', 'send', 'Third']),
    'The dispatcher is archived or deleted. The board keeps the message for the next one.',
  )
  const { messages, project } = JSON.parse(await run(['dispatcher', '--json']))
  assert.equal(project.dispatcher.lost.reason, 'gone')
  const times = messages.map(({ createdAt }: { createdAt: string }) => localTime(new Date(createdAt)))
  assert.equal(
    await run(['dispatcher']),
    `${line}  lost since ${localTime(new Date(lost!.since))}: archived or deleted

Last messages of the orchestrator chat:
${times[0]}
  First
${times[1]} (waits)
  Second
  with two lines
${times[2]} (waits)
  Third`,
  )
  assert.equal(
    await run(['dispatcher', 'remove']),
    'Demo has no dispatcher. The messages of the board go to the orchestrator chat.' +
      `\n\nLast messages of the orchestrator chat:\n${times[0]}\n  First\n${times[1]} (waits)\n  Second\n  with two lines\n${times[2]} (waits)\n  Third`,
  )
  assert.match(await run(['dispatcher', 'send', 'Fourth']), /^3 .*Demo has no dispatcher\./)
  assert.match(await run(['dispatcher', 'register', '--replace'], CHAT), new RegExp(`^1 .*${OUTSIDE}`))
})

test('kanban agents shows the dispatcher, no buffer, and its agents as those of the chat', async (t) => {
  const board = await dispatcherBoard(t)
  const { agents } = board.t3
  await replaceDispatcher(board, 'second')
  agents.addRun('second', { status: 'completed', requestedAt: minutesAgo(3000), startedAt: minutesAgo(3000), completedAt: minutesAgo(2900) })
  agents.addTurn('second', { usedTokens: 90_000, maxTokens: 1_000_000 })
  const idle = await board.agent<AgentList>(CHAT, 'GET', '/agent/agents')
  assert.deepEqual(idle.agents.map(({ threadId, state, context }) => [threadId, state, context!.usedTokens]), [['second', 'completed', 90_000]])
  for (const id of [`buffer-of-${DISPATCHER}`, 'buffer-of-second', DISPATCHER]) {
    agents.addRun(id, { status: 'completed', startedAt: minutesAgo(90), completedAt: minutesAgo(80) })
  }
  agents.addRunning({ id: 'owner', parent: 'second', title: 'Owner: search' }, minutesAgo(3))
  agents.addRunning({ id: 'tests', parent: 'owner', title: 'Tests' }, minutesAgo(2))
  for (let number = 0; number < 12; number++) {
    agents.add({ id: `ended-${number}`, parent: number % 2 ? DISPATCHER : 'second' })
    const time = minutesAgo(20 + number)
    agents.addRun(`ended-${number}`, { status: 'completed', startedAt: time, completedAt: time })
  }
  const list = await board.agent<AgentList>(CHAT, 'GET', '/agent/agents')
  const ids = list.agents.map(({ threadId }) => threadId)
  assert.deepEqual(ids.filter((id) => id.startsWith('ended-')), Array.from({ length: 10 }, (_, number) => `ended-${number}`))
  assert.deepEqual(ids.filter((id) => !id.startsWith('ended-')).sort(), ['owner', 'second', 'tests'])
  // Two ended ones and the first dispatcher.
  assert.equal(list.more, 3)
  const one = (id: string) => list.agents.find(({ threadId }) => threadId === id)!
  assert.deepEqual(list.agents.filter(({ isDispatcher }) => isDispatcher).map(({ threadId }) => threadId), ['second'])
  assert.equal(one('second').context!.usedTokens, 90_000)
  assert.equal(one('owner').parent, null)
  assert.deepEqual(one('tests').parent, { threadId: 'owner', title: 'Owner: search' })
  assert.equal(one('ended-1').parent, null)

  const all = await board.agent<AgentList>(CHAT, 'GET', '/agent/agents?all=1')
  assert.equal(all.more, 0)
  assert.ok(!all.agents.some(({ threadId }) => threadId.startsWith('buffer-of-')))
  const { stdout } = await runCli(board.home, ['agents', '--project', 'DEMO'], { thread: CHAT })
  assert.match(stdout, /^waiting for its agents  Dispatcher  \(dispatcher\)  .*90k of 1000k tokens \(9%\).*  second$/m)
  assert.equal((await board.agent<OrchestratorInfo>(CHAT, 'GET', '/agent/orchestrator')).project.dispatcher!.id, 'second')
})

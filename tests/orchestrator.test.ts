import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OrchestratorInfo, Project, ProjectThread } from '../src/shared/types.ts'
import { DISPATCHER, dispatcherBoard, readDispatcher } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, waitFor } from './harness.ts'
import { hideT3 } from './watch-board.ts'

const register = (board: Board, thread: string | null, body: object = {}, project = 'DEMO') =>
  board.agentRaw(thread, 'POST', '/agent/orchestrator', { userAsked: true, ...body }, project)
const choose = (board: Board, threadId: string | null, projectId = DEMO) =>
  board.webRaw('PUT', `/api/projects/${projectId}/orchestrator`, { threadId })
const demo = async (board: Board) => (await board.state()).projects.find(({ id }) => id === DEMO)!
const linkOf = (id: string) => `https://app.example.com/threads/${id}`

test('a chat registers, a second one needs replace, and the own chat can repeat it', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Main chat' })
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second chat' })
  const read = (thread: string) => board.agent<OrchestratorInfo>(thread, 'GET', '/agent/orchestrator')
  assert.equal((await read(CHAT)).orchestrator, null)
  assert.equal((await register(board, null)).status, 400)

  assert.equal((await register(board, CHAT)).status, 200)
  assert.equal((await register(board, CHAT)).status, 200)
  const { orchestrator, isThisThread, project } = await read(CHAT)
  assert.deepEqual(orchestrator, { id: CHAT, link: linkOf(CHAT), title: 'Main chat' })
  assert.equal(isThisThread, true)
  assert.equal(project.id, DEMO)
  assert.equal((await read('second')).isThisThread, false)

  const refused = await register(board, 'second')
  assert.equal(refused.status, 409)
  assert.equal(
    errorOf(refused).message,
    `Demo already has an orchestrator chat: ${linkOf(CHAT)}. Use --replace only if the user wants this chat to take over.`,
  )
  assert.equal((await register(board, 'second', { replace: true })).status, 200)
  assert.equal((await read('second')).isThisThread, true)
})

test('two chats register at the same time: one wins', async (t) => {
  const board = await Board.create(t)
  for (const id of ['one', 'two']) board.t3.addThread({ id, projectId: DEMO, title: id })
  const responses = await Promise.all([register(board, 'one'), register(board, 'two')])
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409])
})

test('a delegated, a foreign and an unknown thread are refused on both ways', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: 'child', projectId: DEMO, title: 'Child', delegated: true })
  board.t3.addThread({ id: 'gardener', projectId: GARDEN, title: 'Garden chat' })
  const cases: [string, number, RegExp][] = [
    ['child', 403, /^A delegated thread cannot be the orchestrator chat\. Run this in the main chat of the project\.$/],
    ['gardener', 400, /^This chat belongs to Garden planner\. A chat can only be the orchestrator chat of its own project\.$/],
    ['unknown', 503, /^T3 Code cannot show this chat: Thread unknown is no longer available\.$/],
    ['--option', 400, /not a T3 thread id/],
  ]
  for (const [thread, status, message] of cases) {
    for (const response of [await register(board, thread), await choose(board, thread)]) {
      assert.equal(response.status, status, thread)
      assert.match(errorOf(response).message, message)
    }
  }
  assert.equal((await board.webRaw('PUT', `/api/projects/${DEMO}/orchestrator`, {})).status, 400)
  assert.equal((await choose(board, null, 'unknown')).status, 404)
  assert.ok((await board.state()).projects.every(({ orchestrator }) => orchestrator === null))
})

test('a T3 version that does not say whether a chat is delegated: no registration, but messages go out', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: 'other', projectId: DEMO, title: 'Other' })
  board.t3.behave({ show: { hidesRelationship: true } })
  for (const response of [await register(board, 'other', { replace: true }), await choose(board, 'other')]) {
    assert.equal(response.status, 503)
    assert.match(errorOf(response).message, /^This T3 Code version does not say whether the chat is a delegated thread\./)
  }
  await board.createTicket('Still works')
  await board.messages(1)
})

test('the test key lets a delegated thread register', async (t) => {
  const board = await Board.create(t, { config: { allowChildOrchestrator: true } })
  board.t3.addThread({ id: 'child', projectId: DEMO, title: 'Child', delegated: true })
  assert.equal((await register(board, 'child')).status, 200)
})

test('the user sees the threads of a project, chooses one and removes it', async (t) => {
  const board = await Board.create(t)
  const time = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()
  for (let index = 0; index < 51; index++) {
    board.t3.addThread({ id: `chat-${index}`, projectId: DEMO, title: `Chat ${index}`, updatedAt: time(index) })
  }
  board.t3.addThread({ id: 'child', projectId: DEMO, title: 'Child', delegated: true })
  board.t3.addThread({ id: 'gardener', projectId: GARDEN, title: 'Garden chat' })
  const threads = await board.web<ProjectThread[]>('GET', `/api/projects/${DEMO}/threads`)
  assert.equal(threads.length, 50)
  assert.deepEqual(threads[0], {
    id: 'chat-50',
    title: 'Chat 50',
    link: linkOf('chat-50'),
    status: 'idle',
    updatedAt: time(50),
  })

  const choice = await choose(board, 'chat-3')
  const project = JSON.parse(choice.body.toString()) as Project
  assert.deepEqual(project.orchestrator, { id: 'chat-3', link: linkOf('chat-3'), title: 'Chat 3' })
  assert.equal((await choose(board, 'chat-4')).status, 200)
  assert.equal((await choose(board, null)).status, 200)
  assert.equal((await board.state()).projects.find(({ id }) => id === DEMO)!.orchestrator, null)
})

/** The board looks at the states only when somebody asks. */
const NO_TIMER = { timing: { chatCheckMs: 600_000 } }
const read = (board: Board, thread = CHAT) => board.agent<OrchestratorInfo>(thread, 'GET', '/agent/orchestrator')
const infoOf = (response: { body: Buffer }) => JSON.parse(response.body.toString()) as OrchestratorInfo
/** Without the word of the user. */
const registerUnasked = (board: Board, thread: string, body: object = {}) =>
  board.agentRaw(thread, 'POST', '/agent/orchestrator', body)

test('a settled and an archived chat are not in the list and cannot be chosen or registered', async (t) => {
  const board = await Board.create(t)
  for (const id of ['live', 'settled', 'archived', 'deleted', 'not-in-the-database']) {
    board.t3.addThread({ id, projectId: DEMO, title: id, unknown: id === 'not-in-the-database' })
  }
  board.t3.settle('settled')
  board.t3.endThread('archived', 'archived_at')
  board.t3.endThread('deleted', 'deleted_at')
  const list = async () => (await board.web<ProjectThread[]>('GET', `/api/projects/${DEMO}/threads`)).map(({ id }) => id).sort()
  assert.deepEqual(await list(), ['live', 'not-in-the-database'])
  const refusals = {
    settled: 'This chat is settled in T3 Code. Reopen it there first.',
    archived: 'This chat is archived or deleted in T3 Code.',
    deleted: 'This chat is archived or deleted in T3 Code.',
  }
  for (const [id, message] of Object.entries(refusals)) {
    for (const response of [await register(board, id, { replace: true }), await choose(board, id)]) {
      assert.deepEqual([response.status, errorOf(response).message], [409, message])
    }
  }
  assert.equal((await read(board)).orchestrator, null)
  const bringBack = hideT3(board)
  assert.equal((await list()).length, 5)
  bringBack()
})

test('the list leaves settled chats out before its limit', async (t) => {
  const board = await Board.create(t)
  for (let index = 0; index < 52; index++) {
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
    board.t3.addThread({ id: `chat-${index}`, projectId: DEMO, title: `Chat ${index}`, updatedAt })
  }
  for (const id of ['chat-51', 'chat-50']) board.t3.settle(id)
  const threads = await board.web<ProjectThread[]>('GET', `/api/projects/${DEMO}/threads`)
  assert.deepEqual([threads.length, threads[0]!.id, threads.at(-1)!.id], [50, 'chat-49', 'chat-0'])
})

test('a chat that is settled or archived is replaced without replace, and its dispatcher goes', async (t) => {
  const board = await dispatcherBoard(t, { chatCheckMs: 600_000 })
  for (const id of ['second', 'third']) board.t3.addThread({ id, projectId: DEMO, title: id })
  assert.equal((await register(board, 'second')).status, 409)
  board.t3.settle(CHAT)
  const info = infoOf(await register(board, 'second'))
  assert.deepEqual([info.orchestrator!.id, info.project.dispatcher, info.isThisThread], ['second', null, true])
  board.t3.endThread('second', 'archived_at')
  assert.equal(infoOf(await register(board, 'third')).orchestrator!.id, 'third')
})

test('a chat that the user reopened a moment ago is not replaced without replace', async (t) => {
  const board = await Board.create(t, NO_TIMER)
  await board.registerChat()
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  board.t3.settle(CHAT)
  assert.equal((await read(board)).orchestrator, null)
  board.t3.settle(CHAT, false)
  assert.equal((await register(board, 'second')).status, 409)
  // The board state shows the saved state and reads nothing. The conflict keeps what the registration read.
  assert.equal((await demo(board)).orchestrator!.id, CHAT)
  const bringBack = hideT3(board)
  assert.equal((await register(board, 'second')).status, 409)
  bringBack()
  assert.equal((await read(board)).orchestrator!.id, CHAT)
})

test('the user reopens the registered chat and chooses it again: the answer shows it as live', async (t) => {
  const board = await Board.create(t, NO_TIMER)
  await board.registerChat()
  board.t3.settle(CHAT)
  assert.equal((await read(board)).orchestrator, null)
  board.t3.settle(CHAT, false)
  const { orchestrator, inactiveOrchestrator } = await board.web<Project>('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: CHAT })
  assert.deepEqual([orchestrator?.id, inactiveOrchestrator], [CHAT, null])
})

test('the registered chat gets its normal output without the word of the user, also when it is settled', async (t) => {
  const board = await dispatcherBoard(t, { chatCheckMs: 600_000 })
  const normal = infoOf(await registerUnasked(board, CHAT))
  assert.deepEqual([normal.orchestrator!.id, normal.isThisThread, normal.project.dispatcher!.id], [CHAT, true, DISPATCHER])
  board.t3.settle(CHAT)
  const settled = infoOf(await registerUnasked(board, CHAT, { replace: true }))
  assert.deepEqual([settled.orchestrator, settled.isThisThread], [null, true])
  assert.deepEqual([settled.project.inactiveOrchestrator!.id, settled.project.inactiveOrchestrator!.reason], [CHAT, 'settled'])
  assert.deepEqual([settled.project.dispatcher!.id, settled.project.dispatcher!.lost], [DISPATCHER, null])
  // T3 Code does not answer, and the board knows the chat already.
  board.t3.behave({ show: { fail: 'before' } })
  board.t3.settle(CHAT, false)
  assert.equal(infoOf(await registerUnasked(board, CHAT)).orchestrator!.id, CHAT)
})

test('a registration while the T3 database cannot be read counts as live, also after an earlier settle', async (t) => {
  const board = await Board.create(t, NO_TIMER)
  await board.registerChat()
  board.t3.settle(CHAT)
  assert.equal((await read(board)).orchestrator, null)
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  assert.equal((await register(board, 'second')).status, 200)
  const bringBack = hideT3(board)
  assert.equal(infoOf(await register(board, CHAT, { replace: true })).orchestrator!.id, CHAT)
  bringBack()
  assert.equal((await read(board)).orchestrator, null)
})

const NEEDS_USER =
  'Only the user decides which chat is the orchestrator. Nothing changed. ' +
  'Use --user-asked only if the user said in this chat that it is the orchestrator now.'

test('without the word of the user no chat registers, and nothing changes', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  board.t3.addThread({ id: 'gardener', projectId: GARDEN, title: 'Garden chat' })
  const refused = async (thread: string, body: object, project = 'DEMO') => {
    const response = await board.agentRaw(thread, 'POST', '/agent/orchestrator', body, project)
    assert.deepEqual([response.status, errorOf(response).message], [403, NEEDS_USER])
  }
  for (const body of [{}, { replace: true }, { userAsked: false }]) {
    await refused('second', body)
    await refused('gardener', body, 'GP')
  }
  const { project } = await readDispatcher(board)
  assert.deepEqual([project.orchestrator!.id, project.dispatcher!.id], [CHAT, DISPATCHER])
  assert.equal((await board.state()).projects.find(({ id }) => id === GARDEN)!.orchestrator, null)
  assert.equal((await board.agentRaw('second', 'POST', '/agent/orchestrator', { userAsked: 'yes' })).status, 400)
})

test('a registered chat that repeats its registration does not undo a choice of the user in the meantime', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  const shows = board.t3.calls('show').length
  board.t3.behave({ show: { beforeMs: 2000 } })
  const repeated = registerUnasked(board, CHAT, { replace: true })
  await waitFor('the call', () => board.t3.calls('show').length > shows)
  board.t3.behave({})
  assert.equal((await choose(board, 'second')).status, 200)
  const info = infoOf(await repeated)
  assert.deepEqual([info.orchestrator!.id, info.isThisThread], ['second', false])
})

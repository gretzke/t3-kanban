import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OrchestratorInfo, Project, ProjectThread } from '../src/shared/types.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN } from './harness.ts'

const register = (board: Board, thread: string | null, body: object = {}, project = 'DEMO') =>
  board.agentRaw(thread, 'POST', '/agent/orchestrator', body, project)
const choose = (board: Board, threadId: string | null, projectId = DEMO) =>
  board.webRaw('PUT', `/api/projects/${projectId}/orchestrator`, { threadId })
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

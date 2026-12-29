import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Question } from '../src/shared/types.ts'
import { Board, DEMO, settle, waitFor } from './harness.ts'

const ASKER = 'asking-thread'

async function boardWithQuestion(t: TestContext, fields: object = {}): Promise<{ board: Board; question: Question }> {
  const board = await Board.create(t)
  board.t3.addThread({ id: ASKER, projectId: DEMO, title: 'Asks' })
  return { board, question: await ask(board, fields) }
}

function ask(board: Board, fields: object = {}): Promise<Question> {
  return board.agent(ASKER, 'POST', '/agent/questions', {
    question: 'Which color?',
    options: ['Red', 'Blue'],
    ...fields,
  })
}

const answer = (board: Board, key: string, body: object) => board.webRaw('POST', `/api/questions/${key}/answer`, body)

function questionWhere(board: Board, key: string, state: string): Promise<Question> {
  return waitFor(`${key} ${state}`, async () => {
    const question = await board.question(key)
    return question.delivery?.state === state ? question : null
  })
}

test('a human comment reaches the thread once with the file paths, an agent comment does not', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Talk')
  const threadId = await board.startedThread(key)
  const media = await board.upload('photo.jpg', 'not really a photo')
  const clientId = crypto.randomUUID()
  await board.comment(key, 'Look at this', { clientId, mediaIds: [media.id] })
  await board.comment(key, 'Look at this', { clientId, mediaIds: [media.id] })
  await board.agent(threadId, 'POST', `/agent/tickets/${key}/comments`, { body: 'I looked' })
  await waitFor('comment', () => board.t3.messages(threadId).length === 2)
  await settle()
  const messages = board.t3.messages(threadId)
  assert.equal(messages.length, 2)
  assert.match(messages[1]!, new RegExp(`^The user commented on ticket ${key} on the kanban board:\n\nLook at this\n\n`))
  assert.ok(messages[1]!.includes(`Attached files:\n- ${join(board.home, 'media', media.id, 'photo.jpg')}\n`))
  const ticket = await board.ticket(key)
  assert.deepEqual(
    ticket.comments.map((comment) => [comment.author, comment.delivery?.state ?? null]),
    [
      ['human', 'sent'],
      ['agent', null],
    ],
  )
})

test('a comment on a ticket without a thread is not sent', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Parked', { status: 'backlog' })
  await board.comment(key, 'Note')
  assert.equal((await board.ticket(key)).comments[0]!.delivery, null)
})

test('a comment during the start arrives after the start', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { beforeMs: 800 } })
  const { key } = await board.createTicket('Starting')
  await board.ticketWhere(key, 'starting', ({ pickup }) => pickup?.state === 'starting')
  await board.comment(key, 'One more thing')
  const threadId = await board.startedThread(key)
  await waitFor('comment', () => board.t3.messages(threadId).length === 2)
  assert.match(board.t3.messages(threadId)[1]!, /One more thing/)
})

test('a comment during a start that fails is cancelled', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { beforeMs: 500, fail: 'before' } })
  const { key } = await board.createTicket('Fails')
  await board.ticketWhere(key, 'starting', ({ pickup }) => pickup?.state === 'starting')
  await board.comment(key, 'Lost?')
  const ticket = await board.ticketWhere(key, 'failed', ({ pickup }) => pickup?.state === 'failed')
  assert.equal(ticket.comments[0]!.delivery!.state, 'cancelled')
})

test('an open T3 request of the thread holds the comment back', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Waits')
  const threadId = await board.startedThread(key)
  board.t3.setPending(threadId, true)
  await board.comment(key, 'Not an answer to that')
  const waiting = await board.ticketWhere(key, 'waiting', ({ comments }) => comments[0]!.delivery!.error !== null)
  assert.equal(waiting.comments[0]!.delivery!.state, 'pending')
  assert.equal(waiting.comments[0]!.delivery!.error, 'The thread waits for input in T3 Code')
  await board.ticketWhere(key, 'needs input', ({ thread }) => thread?.state === 'needs_input')
  await settle()
  assert.equal(board.t3.calls('send').length, 0)
  assert.equal((await board.webRaw('DELETE', `/api/tickets/${key}`)).status, 409)
  board.t3.setPending(threadId, false)
  await waitFor('comment', () => board.t3.messages(threadId).length === 2)
})

test('a comment is not held back by the slot limit', async (t) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 1 } })
  const first = await board.createTicket('First')
  const threadId = await board.startedThread(first.key)
  board.t3.setStatus(threadId, 'completed')
  await board.ticketWhere(first.key, 'ended', ({ thread }) => thread?.state === 'ended')
  const second = await board.createTicket('Second')
  await board.startedThread(second.key)
  await board.comment(first.key, 'Continue please')
  await waitFor('comment', () => board.t3.messages(threadId).length === 2)
  await board.ticketWhere(first.key, 'running', ({ thread }) => thread?.state === 'running')
})

test('an answer with an option and one with own words reach the thread once, in order', async (t) => {
  const { board, question } = await boardWithQuestion(t, { recommended: 1, blocking: true, context: 'For the logo' })
  assert.equal((await board.state()).counts.openQuestions, 1)
  assert.equal((await board.state()).counts.unreadNotifications, 1)
  const second = await ask(board, { question: 'Which size?' })

  assert.equal((await answer(board, question.key, { option: 0 })).status, 200)
  assert.equal((await answer(board, second.key, { text: 'As large\nas possible' })).status, 200)
  await waitFor('answers', () => board.t3.messages(ASKER).length === 2)
  await settle()
  const [first, own] = board.t3.messages(ASKER)
  assert.equal(board.t3.messages(ASKER).length, 2)
  assert.match(first!, /^The user answered question Q-1 [^]*\nQuestion: Which color\?\nAnswer: Red\n/)
  assert.match(own!, /\nAnswer \(the user's own words\): As large\nas possible\n/)
  assert.deepEqual((await board.question(question.key)).answer, { option: 0, text: 'Red' })
  assert.deepEqual((await board.question(second.key)).answer, { option: null, text: 'As large\nas possible' })
  assert.deepEqual((await board.state()).counts, { openQuestions: 0, unreadNotifications: 0 })
})

test('answers that are not allowed', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  for (const body of [{}, { option: 0, text: 'Both' }, { option: 2 }, { option: -1 }, { option: '0' }, { text: ' ' }]) {
    assert.equal((await answer(board, question.key, body)).status, 400, JSON.stringify(body))
  }
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 1 })
  assert.equal((await answer(board, question.key, { option: 0 })).status, 409)

  const withdrawn = await ask(board)
  await board.agent(ASKER, 'POST', `/agent/questions/${withdrawn.key}/withdraw`, { reason: 'Solved' })
  assert.equal((await answer(board, withdrawn.key, { option: 0 })).status, 409)
  assert.equal((await board.question(withdrawn.key)).withdrawReason, 'Solved')
  const again = await board.agentRaw(ASKER, 'POST', `/agent/questions/${question.key}/withdraw`)
  assert.equal(again.status, 409)
  assert.match(again.body.toString(), /already answered: Blue/)
})

test('questions that are not allowed', async (t) => {
  const board = await Board.create(t)
  const attempt = async (thread: string | null, options: string[], fields: object = {}) =>
    (await board.agentRaw(thread, 'POST', '/agent/questions', { question: 'Ok?', options, ...fields })).status
  assert.equal(await attempt(null, ['a', 'b']), 400)
  assert.equal(await attempt(ASKER, []), 400)
  assert.equal(await attempt(ASKER, ['a']), 400)
  assert.equal(await attempt(ASKER, ['a', 'b', 'c', 'd', 'e']), 400)
  assert.equal(await attempt(ASKER, ['a', 'b'], { recommended: 2 }), 400)
  assert.equal(await attempt(ASKER, ['a', 'line\nbreak']), 400)
  assert.equal(await attempt('--option', ['a', 'b']), 400)
  assert.equal((await board.state()).counts.openQuestions, 0)
})

for (const [moment, behavior] of Object.entries({
  'before the message arrives': { beforeMs: 1200 },
  'after the message arrived': { afterMs: 1200 },
})) {
  test(`SIGKILL ${moment}: the answer arrives once`, async (t) => {
    const { board, question } = await boardWithQuestion(t)
    board.t3.behave({ send: behavior })
    await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
    await waitFor('send', () => board.t3.calls('send').length === 1)
    if ('afterMs' in behavior) await waitFor('message', () => board.t3.messages(ASKER).length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    await questionWhere(board, question.key, 'sent')
    await settle()
    assert.equal(board.t3.messages(ASKER).length, 1)
  })
}

test('an answer that did not arrive is sent again after the crash', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  board.t3.behave({ send: { beforeMs: 300, fail: 'before' } })
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await board.kill()
  await waitFor('end of t3', () => board.row<{ state: string }>('SELECT state FROM deliveries').state === 'sending')
  board.t3.behave({})
  await board.start()
  await questionWhere(board, question.key, 'sent')
  assert.equal(board.t3.messages(ASKER).length, 1)
})

test('without the T3 database the answer is uncertain after a crash, and retry and resolve work', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  const second = await ask(board, { question: 'Second?' })
  const hidden = `${board.t3.t3Database}.away`
  board.t3.behave({ send: { afterMs: 800 } })
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await waitFor('message', () => board.t3.messages(ASKER).length === 1)
  await board.kill()
  renameSync(board.t3.t3Database, hidden)
  await board.start()

  const uncertain = await questionWhere(board, question.key, 'uncertain')
  await settle()
  assert.equal(board.t3.messages(ASKER).length, 1)
  assert.equal((await board.state()).counts.openQuestions, 2)
  assert.equal((await board.webRaw('DELETE', `/api/questions/${question.key}`)).status, 409)
  const listed = await board.web<Question[]>('GET', '/api/questions')
  assert.deepEqual(
    listed.map(({ key }) => key),
    [question.key, second.key],
  )

  board.t3.behave({ send: { fail: 'after' } })
  await board.web('POST', `/api/questions/${second.key}/answer`, { option: 0 })
  const alsoUncertain = await questionWhere(board, second.key, 'uncertain')
  await board.web('POST', `/api/deliveries/${alsoUncertain.delivery!.id}/resolve`)
  await questionWhere(board, second.key, 'sent')

  board.t3.behave({})
  await board.web('POST', `/api/deliveries/${uncertain.delivery!.id}/retry`)
  await questionWhere(board, question.key, 'sent')
  assert.equal(board.t3.messages(ASKER).length, 3)
  assert.equal((await board.webRaw('POST', `/api/deliveries/${uncertain.delivery!.id}/retry`)).status, 409)
})

test('a retry finds a message that arrived late', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  const hidden = `${board.t3.t3Database}.away`
  board.t3.behave({ send: { afterMs: 800 } })
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await waitFor('message', () => board.t3.messages(ASKER).length === 1)
  await board.kill()
  renameSync(board.t3.t3Database, hidden)
  await board.start()
  const uncertain = await questionWhere(board, question.key, 'uncertain')
  renameSync(hidden, board.t3.t3Database)
  await board.web('POST', `/api/deliveries/${uncertain.delivery!.id}/retry`)
  await questionWhere(board, question.key, 'sent')
  assert.equal(board.t3.messages(ASKER).length, 1)
})

test('an answer that cannot be delivered counts as open and is only deleted with force', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  board.t3.behave({ show: { fail: 'before' } })
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await waitFor('error', async () => (await board.question(question.key)).delivery!.error)
  assert.equal((await board.question(question.key)).delivery!.state, 'pending')
  assert.equal((await board.state()).counts.openQuestions, 1)
  assert.equal((await board.webRaw('DELETE', `/api/questions/${question.key}`)).status, 409)
  assert.equal((await board.webRaw('DELETE', `/api/questions/${question.key}?force=1`)).status, 204)
  assert.deepEqual((await board.state()).counts, { openQuestions: 0, unreadNotifications: 0 })
  assert.deepEqual(await board.notifications(), [])
})

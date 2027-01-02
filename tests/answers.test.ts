import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Question } from '../src/shared/types.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, settle, waitFor } from './harness.ts'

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
  assert.deepEqual((await board.question(question.key)).answer, { isPassedOn: false, option: 0, text: 'Red' })
  assert.deepEqual((await board.question(second.key)).answer, { isPassedOn: false, option: null, text: 'As large\nas possible' })
  assert.deepEqual((await board.state()).counts, { openQuestions: 0, unreadNotifications: 0 })
})

test('only an answer to the orchestrator chat asks for a turn without text', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  await board.registerChat()
  await board.registerChat('gardener', GARDEN)
  const { key: ticketKey } = await board.createTicket('Shop', { status: 'backlog' })
  // Both ask about a ticket of the first project.
  const chats = [CHAT, 'gardener']
  const questions = [question]
  for (const chat of chats) {
    const fields = { question: 'Which size?', options: ['S', 'L'], ticketKey }
    questions.push(await board.agent(chat, 'POST', '/agent/questions', fields))
  }
  for (const { key } of questions) assert.equal((await answer(board, key, { option: 0 })).status, 200)
  await waitFor('answers', () => [ASKER, ...chats].every((id) => board.t3.messages(id).length === 1))
  assert.match(board.t3.messages(ASKER)[0]!, /shows the same answer\.\nReference: kb-[0-9a-f]{12}$/)
  for (const chat of chats) {
    assert.match(
      board.t3.messages(chat)[0]!,
      /shows the same answer\.\nDo the work and update the board\. Then end the turn with one short sentence\. The board shows the rest\.\nReference: kb-[0-9a-f]{12}$/,
    )
  }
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

test('only a thread of the project can withdraw a question, whatever project it names', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  board.t3.addThread({ id: 'gardener', projectId: GARDEN, title: 'Garden chat' })
  board.t3.addThread({ id: 'colleague', projectId: DEMO, title: 'Same project' })
  const path = `/agent/questions/${question.key}/withdraw`
  for (const project of ['DEMO', 'GP']) {
    const refused = await board.agentRaw('gardener', 'POST', path, {}, project)
    assert.equal(refused.status, 403)
    assert.equal(errorOf(refused).message, 'Q-1 belongs to another project')
  }
  assert.equal((await board.agentRaw('unknown', 'POST', path)).status, 403)
  assert.equal((await board.agentRaw('colleague', 'POST', path, {}, 'GP')).status, 200)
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
  await waitFor('end of t3', () => board.row<{ state: string }>('SELECT state FROM messages').state === 'sending')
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
  assert.equal((await board.state()).counts.openQuestions, 1)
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

test('an answer that cannot be delivered is not an open question and is only deleted with force', async (t) => {
  const { board, question } = await boardWithQuestion(t)
  board.t3.behave({ show: { fail: 'before' } })
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await waitFor('error', async () => (await board.question(question.key)).delivery!.error)
  assert.equal((await board.question(question.key)).delivery!.state, 'pending')
  assert.equal((await board.state()).counts.openQuestions, 0)
  assert.equal((await board.webRaw('DELETE', `/api/questions/${question.key}`)).status, 409)
  assert.equal((await board.webRaw('DELETE', `/api/questions/${question.key}?force=1`)).status, 204)
  assert.deepEqual((await board.state()).counts, { openQuestions: 0, unreadNotifications: 0 })
  assert.deepEqual(await board.notifications(), [])
})

test('an answer goes out while a board message for the same chat waits', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 60_000, quietMaxMs: 60_000 } })
  await board.registerChat(ASKER)
  const question = await ask(board)
  await board.createTicket('Waits for the quiet time')
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  const [message] = await board.messages(1, ASKER)
  assert.match(message!, /^The user answered question Q-1 /)
})

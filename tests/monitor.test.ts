import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { ThreadState } from '../src/shared/types.ts'
import { Board, settle } from './harness.ts'

async function boardWithThread(t: TestContext) {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Watched')
  const threadId = await board.startedThread(key)
  const reaches = (state: ThreadState) => board.ticketWhere(key, state, ({ thread }) => thread?.state === state)
  return { board, key, threadId, reaches }
}

test('ended, running again, failed with its error', async (t) => {
  const { board, key, threadId, reaches } = await boardWithThread(t)
  board.t3.setStatus(threadId, 'completed')
  const ended = await reaches('ended')
  assert.match(ended.thread!.link!, /^https:\/\//)
  await board.comment(key, 'Go on')
  await reaches('running')
  await board.move(key, 'in_progress')
  board.t3.setStatus(threadId, 'failed', { error: 'Out of tokens' })
  assert.equal((await reaches('failed')).thread!.error, 'Out of tokens')
  assert.deepEqual(
    (await board.notifications()).map(({ kind, body }) => [kind, body]),
    [
      ['thread_ended', 'Thread failed: Out of tokens'],
      ['thread_ended', 'Thread ended'],
    ],
  )
})

test('a thread that waits for its delegates has not ended', async (t) => {
  const { board, key, threadId } = await boardWithThread(t)
  board.t3.setStatus(threadId, 'waiting', { runStatus: 'completed' })
  await settle()
  assert.equal((await board.ticket(key)).thread!.state, 'running')
  assert.equal((await board.notifications()).length, 0)
})

test('an open question gives waiting_answer without a notification, and frees the slot', async (t) => {
  const { board, key, threadId, reaches } = await boardWithThread(t)
  const question = await board.agent<{ key: string }>(threadId, 'POST', '/agent/questions', {
    question: 'Which?',
    options: ['A', 'B'],
    ticketKey: key,
  })
  board.t3.setStatus(threadId, 'completed')
  assert.equal((await reaches('waiting_answer')).openQuestions, 1)
  assert.deepEqual(
    (await board.notifications()).map(({ kind }) => kind),
    ['question'],
  )
  await board.web('POST', `/api/questions/${question.key}/answer`, { option: 0 })
  await reaches('running')
})

test('ten ended turns of one ticket make one notification, also after its deletion', async (t) => {
  const { board, threadId, reaches } = await boardWithThread(t)
  for (let turn = 1; turn <= 10; turn++) {
    board.t3.setStatus(threadId, 'completed')
    await reaches('ended')
    if (turn === 5) {
      assert.equal((await board.notifications()).length, 1)
      await board.web('DELETE', '/api/notifications')
    }
    board.t3.addMessage(threadId, `Turn ${turn}`)
    await reaches('running')
  }
  assert.equal((await board.notifications()).length, 0)
})

test('the monitor works without the T3 database', async (t) => {
  const board = await Board.create(t, { config: { t3Database: '/nonexistent/t3.sqlite' } })
  assert.deepEqual((await board.state()).projects, [])
})

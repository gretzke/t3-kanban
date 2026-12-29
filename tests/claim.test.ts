import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TicketDetail } from '../src/shared/types.ts'
import { Board, CHAT, errorOf } from './harness.ts'

const claim = (board: Board, thread: string | null, key: string, body: object = {}) =>
  board.agentRaw(thread, 'POST', `/agent/tickets/${key}/claim`, body)

const claimedByOther = (key: string, thread: string) =>
  `${key} is claimed by another thread: ${thread}. Choose another ticket, or use --takeover if you replace that thread.`

test('20 parallel claims: one wins, the others get the thread of the winner', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Popular', { status: 'backlog' })
  const threads = Array.from({ length: 20 }, (_, index) => `agent-${index}`)
  const responses = await Promise.all(threads.map((thread) => claim(board, thread, key)))
  const winners = threads.filter((_, index) => responses[index]!.status === 200)
  assert.equal(winners.length, 1)
  const losers = responses.filter((response) => response.status !== 200)
  assert.equal(losers.length, 19)
  for (const response of losers) {
    assert.equal(response.status, 409)
    assert.equal(errorOf(response).message, claimedByOther(key, winners[0]!))
  }
  const ticket = await board.ticket(key)
  assert.equal(ticket.status, 'in_progress')
  assert.equal(ticket.thread!.id, winners[0])
})

test('a second claim of the same thread fails, because its subagents share the thread id', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Mine', { status: 'todo' })
  const responses = await Promise.all([claim(board, CHAT, key), claim(board, CHAT, key)])
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409])
  const { message } = errorOf(responses.find(({ status }) => status === 409)!)
  assert.match(message, new RegExp(`^${key} is already claimed by this thread since \\d{4}-\\S+Z\\. If you made that claim, `))
  assert.equal((await claim(board, CHAT, key, { takeover: true })).status, 409)
})

test('claim rules: no thread id, Review without a thread, takeover', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Rules', { status: 'review' })
  const withoutThread = await claim(board, null, key)
  assert.equal(withoutThread.status, 400)
  assert.match(errorOf(withoutThread).message, /^T3CODE_THREAD_ID is not set/)
  for (const status of ['review', 'done']) {
    await board.move(key, status)
    for (const takeover of [false, true]) {
      const refused = await claim(board, 'agent-1', key, { takeover })
      assert.equal(refused.status, 409)
      assert.match(errorOf(refused).message, /Move it to todo first\.$/)
    }
  }

  await board.move(key, 'in_progress')
  assert.equal((await claim(board, 'agent-1', key)).status, 200)
  const taken = await claim(board, 'agent-2', key)
  assert.equal(taken.status, 409)
  assert.equal(errorOf(taken).message, claimedByOther(key, 'agent-1'))
  assert.equal((await claim(board, 'agent-2', key, { takeover: true })).status, 200)
  assert.equal((await board.ticket(key)).thread!.id, 'agent-2')

  await board.move(key, 'review')
  for (const takeover of [false, true]) {
    assert.match(errorOf(await claim(board, 'agent-1', key, { takeover })).message, /Move it to todo first\.$/)
  }
  assert.equal((await claim(board, 'agent-2', key)).status, 200)
})

test('an agent moves: not to In progress, reports a review once, and the review keeps the thread', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Work', { status: 'backlog' })
  const move = (status: string, body: object = {}) =>
    board.agentRaw('agent-1', 'POST', `/agent/tickets/${key}/move`, { status, ...body })
  const wrong = await move('in_progress')
  assert.equal(wrong.status, 400)
  assert.equal(errorOf(wrong).message, `Use kanban claim ${key}.`)

  await claim(board, 'agent-1', key)
  const review = JSON.parse((await move('review', { comment: 'It works' })).body.toString()) as TicketDetail
  assert.equal(review.status, 'review')
  assert.deepEqual(review.thread, { id: 'agent-1', link: null, title: null })
  assert.deepEqual(
    review.comments.map(({ author, body, delivery }) => ({ author, body, delivery })),
    [{ author: 'agent', body: 'It works', delivery: null }],
  )
  await move('review')
  const notifications = await board.notifications()
  assert.deepEqual(
    notifications.map(({ kind, title, body }) => ({ kind, title, body })),
    [{ kind: 'review', title: `${key} Work`, body: 'Ready for review' }],
  )
})

test('a move to Todo or Backlog by anyone frees the ticket', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Free', { status: 'backlog' })
  const moves: ((status: string) => Promise<unknown>)[] = [
    (status) => board.move(key, status),
    (status) => board.agent('someone', 'POST', `/agent/tickets/${key}/move`, { status }),
  ]
  for (const move of moves) {
    for (const status of ['todo', 'backlog']) {
      assert.equal((await claim(board, 'agent-1', key)).status, 200)
      await move(status)
      assert.equal((await board.ticket(key)).thread, null)
    }
  }
})

test('the time of Done is set when a ticket enters Done and cleared when it leaves', async (t) => {
  const board = await Board.create(t)
  const doneAt = () => board.row<{ done_at: string | null }>('SELECT done_at FROM tickets ORDER BY id DESC').done_at
  const { key } = await board.createTicket('Created as done', { status: 'done' })
  assert.notEqual(doneAt(), null)
  await board.move(key, 'review')
  assert.equal(doneAt(), null)
  await board.move(key, 'done')
  assert.notEqual(doneAt(), null)
})

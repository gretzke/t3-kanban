import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TicketDetail } from '../src/shared/types.ts'
import { Board, DEMO, errorOf, settle, waitFor } from './harness.ts'

const claim = (board: Board, thread: string | null, key: string, body: object = {}) =>
  board.agentRaw(thread, 'POST', `/agent/tickets/${key}/claim`, body)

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
    assert.equal(
      errorOf(response).message,
      `${key} is claimed by another thread: ${winners[0]}. ` +
        'Choose another ticket, or use --takeover if that thread has ended.',
    )
  }
  const ticket = await board.ticket(key)
  assert.equal(ticket.status, 'in_progress')
  assert.equal(ticket.thread!.id, winners[0])
})

test('a claim during the start waits: the started thread gets the ticket, another thread gets 409', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { afterMs: 1000 } })
  const { key } = await board.createTicket('Starting')
  const thread = await waitFor('thread', () => board.t3.threads()[0])
  assert.equal((await board.ticket(key)).pickup!.state, 'starting')
  const [own, other] = await Promise.all([claim(board, thread.thread_id, key), claim(board, 'other-thread', key)])
  assert.equal(own.status, 200)
  assert.equal(other.status, 409)
  const ticket = await board.ticket(key)
  assert.equal(ticket.status, 'in_progress')
  assert.equal(ticket.thread!.id, thread.thread_id)
})

test('a claim gives up when the start takes too long', async (t) => {
  const board = await Board.create(t, { timing: { claimWaitMs: 300 } })
  board.t3.behave({ start: { beforeMs: 2000 } })
  const { key } = await board.createTicket('Slow')
  await waitFor('start', async () => (await board.ticket(key)).pickup?.state === 'starting')
  const response = await claim(board, 'other-thread', key)
  assert.equal(response.status, 409)
  assert.equal(errorOf(response).message, `A thread is starting for ${key}. Try again in one minute.`)
})

test('a second claim of the own thread succeeds and changes nothing', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Mine', { status: 'backlog' })
  await claim(board, 'agent-1', key)
  const first = await board.ticket(key)
  assert.equal((await claim(board, 'agent-1', key)).status, 200)
  assert.deepEqual(await board.ticket(key), first)
})

test('claim rules: no thread id, Review without a thread, takeover', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Rules', { status: 'review' })
  const withoutThread = await claim(board, null, key)
  assert.equal(withoutThread.status, 400)
  assert.match(errorOf(withoutThread).message, /^T3CODE_THREAD_ID is not set/)
  const inReview = await claim(board, 'agent-1', key)
  assert.equal(inReview.status, 409)
  assert.equal(errorOf(inReview).message, `${key} is in Review. Move it to todo first.`)

  await board.move(key, 'in_progress')
  board.t3.addThread({ id: 'agent-1', projectId: DEMO, title: 'One' })
  assert.equal((await claim(board, 'agent-1', key)).status, 200)
  assert.equal((await claim(board, 'agent-2', key, { takeover: true })).status, 409)
  board.t3.setStatus('agent-1', 'completed')
  await board.ticketWhere(key, 'ended', ({ thread }) => thread?.state === 'ended')
  assert.equal((await claim(board, 'agent-2', key)).status, 409)
  assert.equal((await claim(board, 'agent-2', key, { takeover: true })).status, 200)
  assert.equal((await board.ticket(key)).thread!.id, 'agent-2')
})

test('an agent moves: not to In progress, gives a ticket back, reports a review once', async (t) => {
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
  assert.equal(review.thread!.id, 'agent-1')
  assert.equal(review.thread!.state, null)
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

  await claim(board, 'agent-1', key)
  await move('todo')
  assert.equal((await board.ticket(key)).thread, null)
  await settle()
  assert.equal(board.t3.calls('start').length, 0)
})

test('Review back to Todo resumes the old thread, and its first claim moves the ticket', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Again')
  const threadId = await board.startedThread(key)
  await claim(board, threadId, key)
  board.t3.setStatus(threadId, 'completed')
  await board.agent(threadId, 'POST', `/agent/tickets/${key}/move`, { status: 'review' })

  await board.move(key, 'todo')
  await waitFor('resume', () => board.t3.messages(threadId).length === 2)
  await board.startedThread(key)
  assert.match(board.t3.messages(threadId)[1]!, /^The user wants you to continue the work on ticket DEMO-1 /)
  assert.match(board.t3.messages(threadId)[1]!, /Reference: kb-[0-9a-f]{12}$/)
  await claim(board, threadId, key)
  assert.equal((await board.ticket(key)).status, 'in_progress')
  await settle()
  assert.equal(board.t3.threads().length, 1)
  assert.equal(board.t3.messages(threadId).length, 2)
  assert.equal((await board.notifications()).filter(({ kind }) => kind === 'thread_ended').length, 0)
})

test('start with newThread starts a second thread', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Fresh')
  const first = await board.startedThread(key)
  assert.equal((await board.webRaw('POST', `/api/tickets/${key}/start`, { newThread: true })).status, 409)
  board.t3.setStatus(first, 'completed')
  await board.ticketWhere(key, 'ended', ({ thread }) => thread?.state === 'ended')
  await board.web('POST', `/api/tickets/${key}/start`, { newThread: true })
  const ticket = await board.ticketWhere(key, 'new thread', ({ thread }) => thread !== null && thread.id !== first)
  assert.equal(ticket.thread!.state, 'running')
  assert.equal(board.t3.threads().length, 2)
  assert.equal(board.t3.messages(first).length, 1)
})

test('SIGKILL after the resume message arrived: one message and no new thread', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Crash')
  const threadId = await board.startedThread(key)
  board.t3.setStatus(threadId, 'completed')
  await board.move(key, 'review')
  board.t3.behave({ send: { afterMs: 1000 } })
  await board.move(key, 'todo')
  await waitFor('resume', () => board.t3.messages(threadId).length === 2)
  await board.kill()
  await board.start()
  await board.ticketWhere(key, 'resumed', ({ pickup }) => pickup?.state === 'started')
  await settle()
  assert.equal(board.t3.messages(threadId).length, 2)
  assert.equal(board.t3.threads().length, 1)
})

test('start on an In progress ticket with an ended thread runs when a slot frees', async (t) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 1 } })
  const { key } = await board.createTicket('Ended')
  const threadId = await board.startedThread(key)
  await claim(board, threadId, key)
  board.t3.setStatus(threadId, 'completed')
  await board.ticketWhere(key, 'ended', ({ thread }) => thread?.state === 'ended')
  const blocker = await board.createTicket('Blocker')
  await board.startedThread(blocker.key)

  const started = await board.web<TicketDetail>('POST', `/api/tickets/${key}/start`)
  assert.equal(started.status, 'in_progress')
  await settle()
  assert.equal((await board.ticket(key)).pickup!.state, 'queued')
  assert.equal(board.t3.messages(threadId).length, 1)
  await board.move(blocker.key, 'done')
  await waitFor('resume', () => board.t3.messages(threadId).length === 2)
  assert.equal((await board.startedThread(key)), threadId)
})

test('a resume that fails can be tried again on its message', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Resume')
  const threadId = await board.startedThread(key)
  board.t3.setStatus(threadId, 'completed')
  await board.move(key, 'review')
  board.t3.behave({ send: { fail: 'before' } })
  await board.move(key, 'todo')
  const failed = await board.ticketWhere(key, 'failed', ({ pickup }) => pickup?.state === 'failed')
  assert.equal(failed.pickup!.delivery!.state, 'failed')
  assert.equal(board.t3.calls('send').length, 5)
  board.t3.behave({})
  await board.web('POST', `/api/deliveries/${failed.pickup!.delivery!.id}/retry`)
  await waitFor('resume', () => board.t3.messages(threadId).length === 2)
  await board.startedThread(key)
})

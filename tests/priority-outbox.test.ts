import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { createAgentWatch } from '../src/server/agents.ts'
import { HUMAN } from '../src/server/app.ts'
import { retryDelivery } from '../src/server/outbox.ts'
import { startDue } from '../src/server/schedule.ts'
import { editTicket, moveTicket } from '../src/server/tickets.ts'
import { localTime } from '../src/shared/time.ts'
import type { Delivery, Priority, Question, TicketDetail } from '../src/shared/types.ts'
import { Board, CHAT, DEMO, settle, waitFor } from './harness.ts'
import { MINUTE, ScheduleApp, until } from './schedule-app.ts'

const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }
const HOLD = { retry1Ms: 60_000, retry2Ms: 60_000 }

const setPriority = (board: Board, key: string, priority: Priority) =>
  board.web<TicketDetail>('PATCH', `/api/tickets/${key}`, { priority })
const claim = (board: Board, key: string) => board.agent('agent-1', 'POST', `/agent/tickets/${key}/claim`)
const archive = (board: Board, key: string) => board.web('POST', `/api/tickets/${key}/archive`)
const restore = (board: Board, key: string) => board.web('POST', `/api/tickets/${key}/restore`)

async function boardWithChat(t: TestContext, timing: object = {}): Promise<Board> {
  const board = await Board.create(t, { timing })
  await board.registerChat()
  return board
}

const count = (board: Board, where: string) =>
  board.row<{ count: number }>(`SELECT COUNT(*) AS count FROM messages WHERE ${where}`).count

/** Without the reference and the line for the command. */
const newsOf = (message: string) => message.split('\n\nRead a ticket with')[0]!

const URGENT = (key: string) => `Urgent: ${key}. Start it immediately and release it before the other work.`
const HEAD = 'New on the kanban board of Demo.'
const changeOf = (key: string, line: string) => `${URGENT(key)}\n\n${HEAD}\n\nThe user made these tickets urgent:\n- ${line}`
const announcementOf = (key: string, line: string) => `${URGENT(key)}\n\n${HEAD}\n\nTickets in Todo:\n- ${line}`

/** A ticket In progress without a message about it. */
const inProgress = (board: Board, title: string) => board.createTicket(title, { status: 'in_progress' })

/** The chat has an open request, so all messages for it wait. */
function holdChat(board: Board): () => void {
  board.t3.setPending(CHAT, true)
  return () => board.t3.setPending(CHAT, false)
}

const failedOnce = (board: Board, key: string) =>
  board.ticketDelivery(key, 'failed once', ({ state, error }) => state === 'pending' && error !== null)

/** Ends the pause after a failure. With HOLD the test decides when that is. */
async function endPause(board: Board, key: string): Promise<void> {
  const { id } = (await board.ticket(key)).delivery!
  await board.web('POST', `/api/deliveries/${id}/retry`)
}

const sendCount = (board: Board, number: number) =>
  waitFor(`send ${number}`, () => board.t3.calls('send').length === number)

test('a new urgent ticket goes out without the quiet time, a normal one waits', async (t) => {
  const board = await boardWithChat(t, LONG_QUIET)
  await board.createTicket('Fix the crash', { priority: 'urgent' })
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), announcementOf('DEMO-1', 'DEMO-1 Fix the crash (urgent)'))
  await board.createTicket('Normal')
  await board.createTicket('High', { priority: 'high' })
  await board.comment('DEMO-1', 'A comment on an urgent ticket is not urgent')
  await board.messages(1)
  const moved = await board.createTicket('Moved', { status: 'backlog', priority: 'urgent' })
  await board.messages(1)
  await board.move(moved.key, 'todo')
  const [, second] = await board.messages(2)
  assert.ok(
    second!.startsWith(`${URGENT('DEMO-4')}\n\n${HEAD}\n\nTickets in Todo:\n- DEMO-4 Moved (urgent)\n- DEMO-3 High (high)\n- DEMO-2 Normal\n\nComment`),
    second,
  )
})

test('a ticket whose message waits becomes urgent: one message at once', async (t) => {
  const board = await boardWithChat(t, LONG_QUIET)
  const { key } = await board.createTicket('Waits')
  await setPriority(board, key, 'high')
  await settle()
  assert.equal(board.t3.messages(CHAT).length, 0)
  await setPriority(board, key, 'urgent')
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), announcementOf(key, `${key} Waits (urgent)`))
  await board.ticketState(key, 'sent')
})

test('urgent and back while no chat is registered: one normal message', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  const { key } = await board.createTicket('Changed my mind')
  await setPriority(board, key, 'urgent')
  await setPriority(board, key, 'medium')
  await board.registerChat()
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), `${HEAD}\n\nTickets in Todo:\n- ${key} Changed my mind`)
})

test('an announced ticket and one In progress become urgent: one change message each', async (t) => {
  const board = await boardWithChat(t)
  const announced = await board.createTicket('Announced')
  await board.messages(1)
  await setPriority(board, announced.key, 'high')
  await board.messages(1)
  await setPriority(board, announced.key, 'urgent')
  const running = await inProgress(board, 'Move the login')
  await setPriority(board, announced.key, 'urgent')
  await board.messages(2)
  await setPriority(board, running.key, 'urgent')
  const [, first, second] = await board.messages(3)
  assert.equal(newsOf(first!), changeOf('DEMO-1', 'DEMO-1 Announced (todo)'))
  assert.equal(newsOf(second!), changeOf('DEMO-2', 'DEMO-2 Move the login (in progress)'))
  assert.equal((await board.ticket(running.key)).delivery, null)
  for (const status of ['backlog', 'review', 'done']) {
    const { key } = await board.createTicket(status, { status })
    await setPriority(board, key, 'urgent')
  }
  await board.messages(3)
  assert.equal(count(board, 'TRUE'), 3)
})

test('a change that is out of date before the send sends nothing', async (t) => {
  const board = await boardWithChat(t)
  const release = holdChat(board)
  const outdated: [string, (key: string) => Promise<unknown>][] = [
    ['Medium again', (key) => setPriority(board, key, 'medium')],
    ['High', (key) => setPriority(board, key, 'high')],
    ['Review', (key) => board.move(key, 'review')],
    ['Backlog', (key) => board.move(key, 'backlog')],
    ['Archived', (key) => archive(board, key)],
    ['Restored', async (key) => (await archive(board, key), await restore(board, key))],
    ['Deleted', (key) => board.web('DELETE', `/api/tickets/${key}`)],
  ]
  for (const [title, change] of outdated) {
    const { key } = await inProgress(board, title)
    await setPriority(board, key, 'urgent')
    assert.notEqual((await board.ticket(key)).delivery, null, title)
    await change(key)
    if (title !== 'Deleted') assert.equal((await board.ticket(key)).delivery, null, title)
    assert.equal(count(board, "state <> 'cancelled'"), 0, title)
  }
  release()
  await settle()
  assert.equal(board.t3.calls('send').length, 0)
})

test('the archive removes a change also from a message that was tried', async (t) => {
  const board = await boardWithChat(t, HOLD)
  const { key } = await inProgress(board, 'Tried')
  board.t3.behave({ send: { fail: 'before' } })
  await setPriority(board, key, 'urgent')
  await failedOnce(board, key)
  await archive(board, key)
  await restore(board, key)
  assert.equal((await board.ticket(key)).delivery, null)
  assert.equal(count(board, "state <> 'cancelled'"), 0)
})

test('from In progress to Todo and then back to medium before the send: one normal announcement', async (t) => {
  const board = await boardWithChat(t)
  const release = holdChat(board)
  const { key } = await inProgress(board, 'Free again')
  await setPriority(board, key, 'urgent')
  await board.move(key, 'todo')
  await setPriority(board, key, 'medium')
  release()
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), `${HEAD}\n\nTickets in Todo:\n- ${key} Free again`)
})

test('a claim before the send keeps the change', async (t) => {
  const board = await boardWithChat(t)
  const release = holdChat(board)
  const waiting = await board.createTicket('Announcement waits')
  await setPriority(board, waiting.key, 'urgent')
  await claim(board, waiting.key)
  const running = await inProgress(board, 'Claimed again')
  await setPriority(board, running.key, 'urgent')
  await board.move(running.key, 'todo')
  await claim(board, running.key)
  release()
  const [message] = await board.messages(1)
  assert.equal(
    newsOf(message!),
    `Urgent: DEMO-2, DEMO-1. Start them immediately and release them before the other work.\n\n${HEAD}\n\n` +
      'The user made these tickets urgent:\n- DEMO-2 Claimed again (in progress)\n- DEMO-1 Announcement waits (in progress)',
  )
})

test('a change message is being sent, and the ticket goes back to Todo: the announcement goes out too', async (t) => {
  const board = await boardWithChat(t)
  board.t3.behave({ send: { isHeld: true } })
  const { key } = await inProgress(board, 'Moved')
  await setPriority(board, key, 'urgent')
  await sendCount(board, 1)
  await board.move(key, 'todo')
  board.t3.behave({})
  const [first, second] = await board.messages(2)
  assert.equal(newsOf(first!), changeOf(key, `${key} Moved (in progress)`))
  assert.equal(newsOf(second!), announcementOf(key, `${key} Moved (urgent)`))
})

test('a change message failed 5 times, and the ticket goes back to Todo: only the announcement goes out', async (t) => {
  const board = await boardWithChat(t)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await inProgress(board, 'Moved')
  await setPriority(board, key, 'urgent')
  const { id } = await board.ticketState(key, 'failed')
  board.t3.behave({})
  await board.move(key, 'todo')
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), announcementOf(key, `${key} Moved (urgent)`))
  // Its text made the failed message needless, also its notification.
  assert.equal(count(board, `id = ${id} AND state = 'cancelled'`), 1)
  assert.ok((await board.notifications()).every(({ readAt }) => readAt !== null))
  assert.equal((await board.ticket(key)).delivery!.state, 'sent')
})

test('an agent that makes a ticket urgent or creates one causes no message', async (t) => {
  const board = await boardWithChat(t)
  const agent = (method: string, path: string, body: object) => board.agent('agent-1', method, `/agent/tickets${path}`, body)
  const announced = await board.createTicket('Announced')
  await board.messages(1)
  const running = await inProgress(board, 'Running')
  await agent('POST', '', { title: 'New', priority: 'urgent' })
  for (const { key } of [announced, running]) await agent('PATCH', `/${key}`, { priority: 'urgent' })
  await settle()
  assert.equal(count(board, 'TRUE'), 1)
  await board.messages(1)
})

test('an agent makes a ticket urgent whose message waits: the message goes out at once, without a change', async (t) => {
  const board = await boardWithChat(t, LONG_QUIET)
  const { key } = await board.createTicket('Waits')
  await board.agent('agent-1', 'PATCH', `/agent/tickets/${key}`, { priority: 'urgent' })
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), announcementOf(key, `${key} Waits (urgent)`))
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM message_items').count, 1)
})

const ask = (board: Board, thread: string) =>
  board.agent<Question>(thread, 'POST', '/agent/questions', { question: `From ${thread}?`, options: ['Yes', 'No'] })
const answer = (board: Board, key: string) => board.web('POST', `/api/questions/${key}/answer`, { option: 0 })

test('a chat with an open request: the urgent message is the first one, and other threads do not wait', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.addThread({ id: 'other', projectId: DEMO, title: 'Other' })
  const [own, foreign] = [await ask(board, CHAT), await ask(board, 'other')]
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Tried once')
  await failedOnce(board, key)
  board.t3.behave({})
  const release = holdChat(board)
  await endPause(board, key)
  await answer(board, own.key)
  await waitFor('the answer waits', async () => (await board.question(own.key)).delivery!.reason === 'thread_input')
  await board.ticketDelivery(key, 'waits', ({ reason }) => reason === 'thread_input')
  const urgent = await board.createTicket('Crash', { priority: 'urgent' })
  await board.ticketDelivery(urgent.key, 'waits', ({ reason }) => reason === 'thread_input')
  await answer(board, foreign.key)
  await board.messages(1, 'other')
  assert.equal(board.t3.messages(CHAT).length, 0)
  release()
  const messages = await board.messages(3)
  assert.equal(newsOf(messages[0]!), announcementOf(urgent.key, `${urgent.key} Crash (urgent)`))
  assert.ok(messages.slice(1).some((message) => message.includes('The user answered question')))
  assert.ok(messages.slice(1).some((message) => message.includes(`- ${key} Tried once`)))
})

test('an urgent message that waits for its next try holds back the others until it ended', async (t) => {
  const board = await boardWithChat(t)
  const { key: question } = await ask(board, CHAT)
  board.t3.behave({ send: { isHeld: true, fail: 'before' } })
  const urgent = await board.createTicket('Crash', { priority: 'urgent' })
  await sendCount(board, 1)
  await answer(board, question)
  board.t3.behave({ send: { fail: 'before' } })
  const { id } = await board.ticketState(urgent.key, 'failed')
  board.t3.behave({})
  const [message] = await board.messages(1)
  assert.match(message!, /The user answered question/)
  const { ended, began } = board.row<{ ended: string; began: string }>(
    `SELECT attempt_at AS ended, (SELECT first_attempt_at FROM messages WHERE kind = 'answer') AS began
     FROM messages WHERE id = ${id}`,
  )
  assert.ok(began > ended, `${began} is not after ${ended}`)
})

test('an archived urgent ticket does not make its message urgent', async (t) => {
  const board = await boardWithChat(t, HOLD)
  const { key: question } = await ask(board, CHAT)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Crash', { priority: 'urgent' })
  await failedOnce(board, key)
  board.t3.behave({})
  await archive(board, key)
  await answer(board, question)
  assert.match((await board.messages(1))[0]!, /The user answered question/)
  assert.equal(count(board, "kind = 'board' AND state = 'pending'"), 1)
})

test('an urgent ticket comes while the board checks the thread for an answer: it goes first', async (t) => {
  const board = await boardWithChat(t)
  const { key } = await ask(board, CHAT)
  const shows = board.t3.calls('show').length
  board.t3.behave({ show: { isHeld: true } })
  await answer(board, key)
  await waitFor('the check', () => board.t3.calls('show').length === shows + 1)
  await board.createTicket('Crash', { priority: 'urgent' })
  board.t3.behave({})
  const [first, second] = await board.messages(2)
  assert.match(first!, /^Urgent: DEMO-1\./)
  assert.match(second!, /The user answered question/)
  assert.equal(board.t3.calls('show').length, shows + 3)
})

test('a chat with a running turn gets the urgent message at once, with the same command', async (t) => {
  const board = await boardWithChat(t)
  await board.createTicket('Normal')
  await board.messages(1)
  board.t3.addTurn(CHAT, { status: 'running' })
  await board.createTicket('Crash', { priority: 'urgent' })
  await board.messages(2)
  const [normal, urgent] = board.t3.calls('send')
  assert.deepEqual(urgent, normal)
})

test('an urgent message with started tickets that waits holds back no other', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  const due = world.scheduled('Due', { priority: 'urgent' })
  await world.run(MINUTE)
  assert.equal(world.sends, 0)
  const ordinary = world.create('Ordinary')
  await world.deliver()
  assert.match(world.t3.messages(CHAT)[0]!, new RegExp(`Tickets in Todo:\n- ${ordinary} Ordinary\n\nRead`))
  assert.equal(world.ticket(due).delivery!.state, 'pending')
})

test('a ticket becomes urgent in the pause after a failed send: one message, and it is urgent', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Crash')
  await failedOnce(board, key)
  board.t3.behave({})
  await setPriority(board, key, 'urgent')
  assert.equal(count(board, "state = 'pending'"), 2)
  await endPause(board, key)
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), announcementOf(key, `${key} Crash (urgent)`))
  assert.equal(board.t3.calls('send').length, 2)
  assert.deepEqual([count(board, "state = 'sent'"), count(board, "state = 'cancelled'")], [1, 1])
})

test('the same with a send whose result is not clear: the board finds the message, and the change goes away', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Crash')
  await failedOnce(board, key)
  board.t3.behave({ send: { fail: 'after' } })
  await setPriority(board, key, 'urgent')
  await endPause(board, key)
  await board.messages(1)
  assert.deepEqual([count(board, "state = 'sent'"), count(board, "state = 'cancelled'")], [1, 1])
})

test('the next try fails too, and the ticket is claimed: the change goes out', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Crash')
  await failedOnce(board, key)
  await setPriority(board, key, 'urgent')
  await endPause(board, key)
  await waitFor('the second failure', () => count(board, 'retries = 1 AND failures = 1') === 1)
  assert.equal(board.t3.calls('send').length, 2)
  board.t3.behave({})
  await claim(board, key)
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), changeOf(key, `${key} Crash (in progress)`))
})

test('the first send arrived late, so its text did not say urgent: the change goes out', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Crash')
  await failedOnce(board, key)
  board.t3.behave({})
  board.t3.addMessage(CHAT, `Reference: ${board.firstRef()}`)
  await setPriority(board, key, 'urgent')
  await endPause(board, key)
  const [, message] = await board.messages(2)
  assert.equal(newsOf(message!), changeOf(key, `${key} Crash (todo)`))
})

test('a ticket becomes urgent while its message is being sent: the change follows', async (t) => {
  const board = await boardWithChat(t)
  board.t3.behave({ send: { isHeld: true } })
  const { key } = await board.createTicket('Crash')
  await sendCount(board, 1)
  await setPriority(board, key, 'urgent')
  board.t3.behave({})
  const [first, second] = await board.messages(2)
  assert.equal(newsOf(first!), `${HEAD}\n\nTickets in Todo:\n- ${key} Crash`)
  assert.equal(newsOf(second!), changeOf(key, `${key} Crash (todo)`))
})

test('a restart with a waiting change: it goes out once', async (t) => {
  const board = await boardWithChat(t)
  const release = holdChat(board)
  const { key } = await inProgress(board, 'Crash')
  await setPriority(board, key, 'urgent')
  await board.ticketDelivery(key, 'waits', ({ reason }) => reason === 'thread_input')
  await board.kill()
  release()
  await board.start()
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), changeOf(key, `${key} Crash (in progress)`))
})

test('a change that failed 5 times is on the ticket, and Retry sends it', async (t) => {
  const board = await boardWithChat(t)
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await inProgress(board, 'Crash')
  await setPriority(board, key, 'urgent')
  const { id } = await board.ticketState(key, 'failed')
  assert.equal(board.t3.calls('send').length, 5)
  board.t3.behave({})
  await board.web('POST', `/api/deliveries/${id}/retry`)
  await board.messages(1)
  assert.equal((await board.ticket(key)).delivery, null)
})

/** The board cannot tell whether a message arrived. */
function hideT3(board: Board): void {
  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
}

test('an uncertain change: Retry sends it again, and Resolve ends it', async (t) => {
  const board = await boardWithChat(t)
  hideT3(board)
  for (const [action, messages] of [['retry', 2], ['resolve', 3]] as const) {
    board.t3.behave({ send: { fail: 'after' } })
    const { key } = await inProgress(board, action)
    await setPriority(board, key, 'urgent')
    const { id } = await board.ticketState(key, 'uncertain')
    board.t3.behave({})
    await board.web<Delivery>('POST', `/api/deliveries/${id}/${action}`)
    await board.messages(messages)
    assert.equal((await board.ticket(key)).delivery, null)
  }
})

test('an uncertain announcement stays visible next to a change that arrived', async (t) => {
  const board = await boardWithChat(t)
  hideT3(board)
  board.t3.behave({ send: { fail: 'after' } })
  const { key } = await board.createTicket('Unclear')
  const { id } = await board.ticketState(key, 'uncertain')
  board.t3.behave({})
  const release = holdChat(board)
  await setPriority(board, key, 'urgent')
  assert.equal((await board.ticket(key)).delivery!.id, id)
  release()
  const [, change] = await board.messages(2)
  assert.equal(newsOf(change!), changeOf(key, `${key} Unclear (todo)`))
  assert.deepEqual([(await board.ticket(key)).delivery!.id, (await board.ticket(key)).delivery!.state], [id, 'uncertain'])

  await board.move(key, 'backlog')
  const startAt = `${new Date().getUTCFullYear() + 2}-01-04T00:00:00.000Z`
  const setTime = () => board.webRaw('PATCH', `/api/tickets/${key}`, { startAt })
  assert.equal((await setTime()).status, 409)
  await board.web('POST', `/api/deliveries/${id}/resolve`)
  assert.equal((await setTime()).status, 200)
  assert.equal((await board.ticket(key)).startAt, startAt)
  await board.messages(2)
})

/* Tickets with a start time. */

const makeUrgent = (world: ScheduleApp, key: string) => editTicket(world.app, HUMAN, key, { priority: 'urgent' })
const messageCount = (world: ScheduleApp) =>
  world.app.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM messages')!.count

test('an urgent ticket keeps its start time', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const keys = [world.create('One', { startAt: world.now(10 * MINUTE), priority: 'urgent' }), world.create('Two', { startAt: world.now(10 * MINUTE) })]
  makeUrgent(world, keys[1]!)
  await world.run(9 * MINUTE)
  assert.deepEqual([world.sends, messageCount(world), world.ticket(keys[0]!).status], [0, 0, 'backlog'])
  await world.run(2 * MINUTE)
  assert.equal(world.sends, 1)
})

test('due tickets start in the order of their priority, then of their time', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const create = (title: string, minutes: number, priority: Priority) =>
    world.create(title, { startAt: world.now(minutes * MINUTE), priority })
  const keys = [create('Low', 1, 'low'), create('Late', 4, 'high'), create('Early', 2, 'high'), create('Urgent', 5, 'urgent')]
  const at = keys.map((key) => localTime(new Date(world.ticket(key).startAt!)))
  await world.run(6 * MINUTE)
  const [message, ...others] = world.t3.messages(CHAT)
  assert.deepEqual(others, [])
  const lines = [
    `- ${keys[3]} Urgent (urgent) (start time ${at[3]})`,
    `- ${keys[2]} Early (high) (start time ${at[2]})`,
    `- ${keys[1]} Late (high) (start time ${at[1]})`,
    `- ${keys[0]} Low (low) (start time ${at[0]})`,
  ]
  assert.ok(message!.startsWith(`${URGENT(keys[3]!)}\n\n${HEAD}\n\nTickets in Todo:\n${lines.join('\n')}\n\nA ticket with`), message)
})

test('more than 20 due tickets: the first message has those with the highest priority', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  for (let index = 0; index < 20; index++) world.scheduled(`Normal ${index}`)
  const last = world.scheduled('Crash', { priority: 'urgent' })
  await world.run(MINUTE)
  await world.run(MINUTE)
  const [first, second] = world.t3.messages(CHAT)
  assert.ok(first!.startsWith(URGENT(last)))
  assert.deepEqual([first, second].map((message) => message!.match(/^- DEMO-/gm)!.length), [20, 1])
})

test('a started ticket becomes urgent after its message: one change, and the repeat has the pause and number of today', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Again')
  await world.run(MINUTE)
  world.endTurn('failed')
  makeUrgent(world, key)
  await world.deliver()
  assert.equal(world.sends, 2)
  assert.equal(newsOf(world.t3.messages(CHAT)[1]!), changeOf(key, `${key} Again (todo)`))
  world.endTurn('completed')
  await world.run(MINUTE - 1000)
  assert.equal(world.sends, 2)
  await world.run(1000)
  assert.equal(world.sends, 3)
  assert.match(world.t3.messages(CHAT)[2]!, /\(urgent\) \(start time .+, message 2 because the turn before failed\)/)
})

test('the first turn completes while a repeat waits, and the ticket became urgent: the change still goes out', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Resumed')
  await world.run(MINUTE)
  world.endTurn('failed')
  world.t3.setPending(CHAT, true)
  await world.run(MINUTE)
  assert.equal(world.ticket(key).delivery!.state, 'pending')
  makeUrgent(world, key)
  await world.deliver()
  assert.equal(world.sends, 1)
  world.t3.addTurn(CHAT, { status: 'completed', endedAt: world.now() }, 'limit')
  await world.run(1000)
  world.t3.setPending(CHAT, false)
  await world.run(2 * MINUTE)
  assert.equal(world.sends, 2)
  assert.equal(newsOf(world.t3.messages(CHAT)[1]!), changeOf(key, `${key} Resumed (todo)`))
})

test('a start message that was never sent becomes urgent: one message', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  const key = world.scheduled('Offline')
  await world.run(MINUTE)
  makeUrgent(world, key)
  await world.deliver()
  assert.deepEqual([world.sends, messageCount(world)], [0, 1])
  world.isOnline = true
  await world.run(MINUTE)
  assert.equal(world.sends, 1)
  assert.ok(world.t3.messages(CHAT)[0]!.startsWith(URGENT(key)))
})

test('a failed start message: a Retry with an urgent text makes the change needless', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.behave({ send: { fail: 'before' } })
  const key = world.scheduled('Failed')
  for (let index = 0; index < 6; index++) await world.run(10 * MINUTE)
  const { delivery } = world.ticket(key)
  assert.equal(delivery!.state, 'failed')
  world.t3.setPending(CHAT, true)
  makeUrgent(world, key)
  await world.deliver()
  world.t3.behave({})
  world.app.db.tx(() => void retryDelivery(world.app, HUMAN, delivery!.id))
  await world.deliver()
  world.t3.setPending(CHAT, false)
  await world.run(MINUTE)
  const messages = world.t3.messages(CHAT)
  assert.equal(messages.length, 1)
  assert.match(messages[0]!, /^Urgent: /)
})

/** New items wait for an hour, except in an urgent message. */
function setLongQuiet(world: ScheduleApp): void {
  Object.assign(world.app.config.timing, { quietMs: 60 * MINUTE, quietMaxMs: 60 * MINUTE })
}

test('an announcement never joins a message that is older than the last one of its ticket', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  setLongQuiet(world)
  world.create('Waits')
  const key = world.scheduled('Again', { priority: 'urgent' })
  await world.run(MINUTE)
  const first = world.ticket(key).delivery!
  assert.deepEqual([world.sends, first.state], [1, 'sent'])
  world.t3.setPending(CHAT, true)
  for (const status of ['backlog', 'todo'] as const) moveTicket(world.app, HUMAN, key, { status })
  const second = world.ticket(key).delivery!
  assert.equal(second.state, 'pending')
  assert.ok(second.id > first.id)
})

test('an uncertain change stays visible next to a later one that arrived', async (t) => {
  const board = await boardWithChat(t)
  hideT3(board)
  board.t3.behave({ send: { fail: 'after' } })
  const { key } = await inProgress(board, 'Unclear')
  await setPriority(board, key, 'urgent')
  const { id } = await board.ticketState(key, 'uncertain')
  board.t3.behave({})
  await setPriority(board, key, 'medium')
  await setPriority(board, key, 'urgent')
  await board.messages(2)
  await waitFor('the second change', () => count(board, "state = 'sent'") === 1)
  const { delivery } = await board.ticket(key)
  assert.deepEqual([delivery?.id, delivery?.state], [id, 'uncertain'])
  await board.web('POST', `/api/deliveries/${id}/resolve`)
  assert.equal((await board.ticket(key)).delivery, null)
})

test('a repeat that waits becomes urgent: it goes out at once, and the chat hears of the change once', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Again')
  await world.run(MINUTE)
  setLongQuiet(world)
  const other = world.create('Waits')
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.deepEqual([world.sends, world.ticket(key).delivery!.state], [1, 'pending'])
  makeUrgent(world, key)
  await world.deliver()
  const repeat = world.t3.messages(CHAT)[1]!
  assert.ok(repeat.startsWith(`${URGENT(key)}\n\n${HEAD}\n\nTickets in Todo:\n- ${key} Again (urgent) (start time `), repeat)
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  await world.run(60 * MINUTE)
  assert.equal(newsOf(world.t3.messages(CHAT)[2]!), `${HEAD}\n\nTickets in Todo:\n- ${other} Waits`)
  assert.equal(world.sends, 3)
})

for (const isOnline of [true, false]) {
  const name = isOnline ? 'it goes first' : 'without a connection it lets the message pass'
  test(`an urgent start comes while the board checks the thread for a normal message: ${name}`, async (t) => {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    world.isOnline = isOnline
    const urgent = world.scheduled('Due', { priority: 'urgent' })
    world.t3.behave({ show: { isHeld: true } })
    const ordinary = world.create('Ordinary')
    const delivered = world.deliver()
    await until('the check', () => world.t3.calls('show').length === 1)
    world.advance(MINUTE)
    startDue(world.app, new Date())
    world.t3.behave({})
    await delivered
    const news = world.t3.messages(CHAT).map(newsOf)
    assert.equal(news.length, isOnline ? 2 : 1)
    if (isOnline) assert.ok(news[0]!.startsWith(URGENT(urgent)), news[0])
    assert.equal(news.at(-1), `${HEAD}\n\nTickets in Todo:\n- ${ordinary} Ordinary`)
    // The urgent one was tried once, before the other one.
    assert.deepEqual([world.onlineChecks, world.t3.calls('show').length], [1, 3])
    assert.equal(world.ticket(urgent).delivery!.state, isOnline ? 'sent' : 'pending')
  })
}

/* A change item is no announcement. */

test('a restore announces a ticket of which the chat only heard that it became urgent', async (t) => {
  const board = await boardWithChat(t)
  const { key } = await board.agent<TicketDetail>('agent-1', 'POST', '/agent/tickets', { title: 'Of an agent' })
  await setPriority(board, key, 'urgent')
  await board.messages(1)
  await archive(board, key)
  await restore(board, key)
  const [first, second] = await board.messages(2)
  assert.equal(newsOf(first!), changeOf(key, `${key} Of an agent (todo)`))
  assert.equal(newsOf(second!), announcementOf(key, `${key} Of an agent (urgent)`))
})

test('an uncertain change does not stop a new start time', async (t) => {
  const board = await boardWithChat(t)
  hideT3(board)
  board.t3.behave({ send: { fail: 'after' } })
  const { key } = await inProgress(board, 'Unclear')
  await setPriority(board, key, 'urgent')
  await board.ticketState(key, 'uncertain')
  await board.move(key, 'backlog')
  const startAt = `${new Date().getUTCFullYear() + 2}-01-04T00:00:00.000Z`
  await board.web('PATCH', `/api/tickets/${key}`, { startAt })
  assert.equal((await board.ticket(key)).startAt, startAt)
})

test('a started ticket joins an older message than its change: a failed turn still causes a repeat', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  world.scheduled('First')
  await world.run(MINUTE)
  const key = world.create('Changed', { status: 'in_progress' })
  makeUrgent(world, key)
  await world.deliver()
  assert.equal(world.sends, 1)
  world.endTurn('completed')
  moveTicket(world.app, HUMAN, key, { status: 'backlog' })
  editTicket(world.app, HUMAN, key, { startAt: world.now(MINUTE) })
  await world.run(MINUTE)
  assert.equal(messageCount(world), 2)
  world.isOnline = true
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.match(world.t3.messages(CHAT)[2]!, new RegExp(`- ${key} Changed \\(urgent\\) .+ message 2 because`))
})

test('medium and urgent again while the change is being sent, and the send fails: one message', async (t) => {
  const board = await boardWithChat(t, HOLD)
  board.t3.behave({ send: { isHeld: true, fail: 'before' } })
  const { key } = await inProgress(board, 'Crash')
  await setPriority(board, key, 'urgent')
  await sendCount(board, 1)
  await setPriority(board, key, 'medium')
  await setPriority(board, key, 'urgent')
  // The command can read its behavior after its call is visible, so the failure stays until it happened.
  board.t3.behave({ send: { fail: 'before' } })
  await failedOnce(board, key)
  board.t3.behave({})
  assert.equal(count(board, 'TRUE'), 1)
  await endPause(board, key)
  const [message] = await board.messages(1)
  assert.equal(newsOf(message!), changeOf(key, `${key} Crash (in progress)`))
})

test('a change and a new announcement after a start message: both go into one message, not into an older one', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Again')
  world.advance(MINUTE / 2)
  world.t3.setPending(CHAT, true)
  const older = world.create('Older')
  await world.deliver()
  assert.equal(world.ticket(older).delivery!.reason, 'thread_input')
  world.t3.setPending(CHAT, false)
  await world.run(MINUTE / 2)
  assert.equal(world.sends, 1)
  moveTicket(world.app, HUMAN, key, { status: 'in_progress' })
  makeUrgent(world, key)
  moveTicket(world.app, HUMAN, key, { status: 'todo' })
  await world.deliver()
  await world.run(MINUTE)
  const [, ...later] = world.t3.messages(CHAT).map(newsOf)
  assert.deepEqual(later, [announcementOf(key, `${key} Again (urgent)`), `${HEAD}\n\nTickets in Todo:\n- ${older} Older`])
})

/* Next to a message about an agent that stalled. */

/** An agent of the chat stalled now, and the message about it is due. */
async function worldWithStall(t: TestContext): Promise<{ world: ScheduleApp; check: (ms?: number) => void }> {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const watch = createAgentWatch(world.app)
  const check = (ms = 0) => {
    world.advance(ms)
    watch.check(new Date())
  }
  check()
  world.t3.agents.addRunning({ id: 'agent', parent: CHAT, title: 'Fix the login' }, world.now())
  for (let minute = 0; minute < 20; minute++) check(MINUTE)
  assert.equal(messageCount(world), 1)
  return { world, check }
}

function assertUrgentThenStall(world: ScheduleApp, key: string): void {
  const [first, second, ...others] = world.t3.messages(CHAT)
  assert.equal(newsOf(first!), announcementOf(key, `${key} Crash (urgent)`))
  assert.match(second!, /^Agents without activity:\n- "Fix the login" /)
  assert.deepEqual(others, [])
}

test('a chat with an open request, a stall and an urgent ticket: the urgent message goes first, then the stall', async (t) => {
  const { world, check } = await worldWithStall(t)
  world.t3.setPending(CHAT, true)
  await world.deliver()
  const key = world.create('Crash', { priority: 'urgent' })
  await world.deliver()
  assert.deepEqual([world.sends, messageCount(world)], [0, 2])
  world.t3.setPending(CHAT, false)
  check(MINUTE)
  await world.deliver()
  assertUrgentThenStall(world, key)
})

test('an urgent ticket comes while the board checks the thread for a stall: it goes first, then the stall', async (t) => {
  const { world } = await worldWithStall(t)
  world.t3.behave({ show: { isHeld: true } })
  const delivered = world.deliver()
  await until('the check', () => world.t3.calls('show').length === 1)
  const key = world.create('Crash', { priority: 'urgent' })
  world.t3.behave({})
  await delivered
  assertUrgentThenStall(world, key)
  assert.equal(world.t3.calls('show').length, 3)
})

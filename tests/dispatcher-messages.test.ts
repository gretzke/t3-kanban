import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { DeliveryState, Question, TicketSummary } from '../src/shared/types.ts'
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
import { Board, CHAT, DEMO, GARDEN, waitFor } from './harness.ts'
import { hideT3 } from './watch-board.ts'

/** Each message goes once to the right thread. */

const LAST_LINE = 'Do the work and update the board. Then end the turn with one short sentence. The user does not read it.'
const withoutRef = (message: string) => message.replace(/kb-[0-9a-f]{12}$/, 'REF')
const waitForDispatcher = (board: Board) => (key: string) =>
  board.ticketDelivery(key, 'waits', ({ state, reason }) => state === 'pending' && reason === 'no_dispatcher')

test('tickets, comments, urgent changes, due tickets and stalls go to the dispatcher, and nothing to the chat', async (t) => {
  const board = await dispatcherBoard(t, { agentCheckMs: 100, agentQuietMs: 500 })
  const { key } = await board.createTicket('Fix the login')
  assert.equal(
    withoutRef((await board.messages(1, DISPATCHER))[0]!),
    `New on the kanban board of Demo.

Tickets in Todo:
- ${key} Fix the login

Read a ticket with \`${board.home}/bin/kanban show <KEY>\`. The kanban board sent this message for the user.
${LAST_LINE}
Reference: REF`,
  )
  await board.comment(key, 'Look at this')
  assert.match((await board.messages(2, DISPATCHER))[1]!, /Comment from the user on DEMO-1:\nLook at this\n/)
  await board.web('PATCH', `/api/tickets/${key}`, { priority: 'urgent' })
  assert.match((await board.messages(3, DISPATCHER))[2]!, /^Urgent: DEMO-1\./)
  await board.createTicket('Later', { status: 'backlog', startAt: new Date(Date.now() + 1500).toISOString() })
  assert.match((await board.messages(4, DISPATCHER))[3]!, /- DEMO-2 Later \(start time /)
  board.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, minutesAgo(23))
  const stall = (await board.messages(5, DISPATCHER))[4]!
  assert.match(stall, /^Agents without activity:\n- "Owner: search" shows no activity for 23 min\. Thread: owner\n\n/)
  assert.ok(withoutRef(stall).endsWith(`The user did not write it.\n${LAST_LINE}\nReference: REF`))
  await board.messages(0)
})

async function ask(board: Board, thread: string, fields: object = {}): Promise<Question> {
  return board.agent(thread, 'POST', '/agent/questions', { question: `From ${thread}?`, options: ['Red', 'Blue'], ...fields })
}

test('an answer goes to the thread that now works for the asker', async (t) => {
  const board = await dispatcherBoard(t)
  const answer = ({ key }: Question) => board.web('POST', `/api/questions/${key}/answer`, { option: 0 })
  board.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  await board.registerChat('gardener', GARDEN)
  const { key: ticketKey } = await board.createTicket('Seeds', { projectId: GARDEN, status: 'backlog' })
  const text = (key: string, asker: string, second: string, last: string) =>
    `The user answered question ${key} on the kanban board.${second && `\n\n${second}`}

Question: From ${asker}?
Answer: Red

This is the user's answer, sent by the kanban board. \`${board.home}/bin/kanban question show ${key}\` shows the same answer.${last && `\n${last}`}
Reference: REF`
  const arrived = async (count: number, thread: string) => withoutRef((await board.messages(count, thread)).at(-1)!)

  const old = await ask(board, DISPATCHER)
  await answer(await ask(board, CHAT))
  assert.equal(await arrived(1, DISPATCHER), text('Q-2', CHAT, 'The orchestrator chat asked this question.', LAST_LINE))
  await answer(await ask(board, DISPATCHER))
  assert.equal(await arrived(2, DISPATCHER), text('Q-3', DISPATCHER, '', LAST_LINE))
  // The project of the asker counts, not the one of the ticket.
  await answer(await ask(board, CHAT, { ticketKey }))
  assert.match(await arrived(3, DISPATCHER), /question Q-4 /)
  await answer(await ask(board, 'worker'))
  assert.equal(await arrived(1, 'worker'), text('Q-5', 'worker', '', ''))

  await replaceDispatcher(board, 'second')
  const older = await ask(board, DISPATCHER)
  await answer(old)
  assert.equal(await arrived(1, 'second'), text('Q-1', DISPATCHER, 'An earlier dispatcher asked this question.', LAST_LINE))
  await board.agent(CHAT, 'DELETE', '/agent/dispatcher')
  await answer(older)
  const chatLine = 'Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.'
  assert.equal(await arrived(1, CHAT), text('Q-6', DISPATCHER, 'An earlier dispatcher asked this question.', chatLine))
  await board.messages(3, DISPATCHER)
  await board.messages(0, 'gardener')
})

/** A chat without a dispatcher, and one that can register. */
async function chatBoard(t: Parameters<typeof dispatcherBoard>[0], timing: Parameters<typeof dispatcherBoard>[1] = {}) {
  const board = await Board.create(t, { timing })
  await board.registerChat()
  addDispatcherThread(board.t3)
  return { board, register: async () => assert.equal((await registerRaw(board, DISPATCHER)).status, 200) }
}

test('a registration while a ticket waits: once to the dispatcher, also after a crash', async (t) => {
  const { board, register } = await chatBoard(t, { quietMs: 5000, quietMaxMs: 5000 })
  const { key } = await board.createTicket('Waits')
  await register()
  await board.kill()
  await board.start()
  await board.ticketState(key, 'sent')
  await board.messages(1, DISPATCHER)
  await board.messages(0)
})

for (const isKilled of [false, true]) {
  test(`a registration during a send to the chat that arrives late${isKilled ? ', and a crash' : ''}: not again`, async (t) => {
    const { board, register } = await chatBoard(t)
    board.t3.behave({ send: { beforeMs: 1500 } })
    const { key } = await board.createTicket('Late')
    await waitFor('send', () => board.t3.calls('send').length === 1)
    await register()
    if (isKilled) {
      await board.kill()
      await board.start()
    }
    await board.ticketState(key, 'sent')
    await board.messages(1)
    await board.messages(0, DISPATCHER)
  })
}

test('a registration during a send to the chat that does not arrive: once to the dispatcher', async (t) => {
  const { board, register } = await chatBoard(t)
  board.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
  const { key } = await board.createTicket('Rejected')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await register()
  board.t3.behave({})
  await board.ticketState(key, 'sent')
  await board.messages(1, DISPATCHER)
  await board.messages(0)
})

test('an uncertain message waits for the user, and then goes to the dispatcher', async (t) => {
  const { board, register } = await chatBoard(t)
  board.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
  const { key } = await board.createTicket('Unclear')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  const bringBack = hideT3(board)
  const { id } = await board.ticketState(key, 'uncertain')
  bringBack()
  board.t3.behave({})
  await register()
  await board.messages(0, DISPATCHER)
  assert.equal((await board.ticket(key)).delivery!.state, 'uncertain')
  await board.web('POST', `/api/deliveries/${id}/retry`)
  await board.messages(1, DISPATCHER)
  await board.messages(0)
})

const facts = (board: Board) =>
  ({ ...board.row<object>('SELECT state, attempts, failures, error FROM messages ORDER BY id DESC LIMIT 1') })
const UNTOUCHED = { state: 'pending' as DeliveryState, attempts: 0, failures: 0, error: null }

for (const moment of ['before the message', 'during the check of the thread', 'during a send that T3 Code rejects']) {
  test(`the dispatcher is archived ${moment}: no attempt counts, and the next one gets the message once`, async (t) => {
    const board = await dispatcherBoard(t)
    const command = moment.includes('check') ? 'show' : 'send'
    const calls = board.t3.calls(command).length
    if (moment.startsWith('before')) board.t3.endThread(DISPATCHER, 'archived_at')
    else board.t3.behave({ [command]: { beforeMs: 1000, ...(command === 'send' ? { fail: 'before' } : {}) } })
    const { key } = await board.createTicket('Kept')
    if (!moment.startsWith('before')) {
      await waitFor(command, () => board.t3.calls(command).length === calls + 1)
      board.t3.endThread(DISPATCHER, 'archived_at')
    }
    await waitForDispatcher(board)(key)
    assert.deepEqual(facts(board), UNTOUCHED)
    assert.equal((await readDispatcher(board)).project.dispatcher!.lost!.reason, 'gone')
    assert.equal((await board.state()).projects.find(({ id }) => id === DEMO)!.dispatcher!.lost!.reason, 'gone')
    board.t3.behave({})
    await sleep(500)
    assert.deepEqual(facts(board), UNTOUCHED)

    await replaceDispatcher(board, 'second')
    await board.ticketState(key, 'sent')
    await board.messages(1, 'second')
    for (const thread of [CHAT, DISPATCHER]) await board.messages(0, thread)
    assert.deepEqual(await board.notifications(), [])
  })
}

test('the dispatcher is archived during a send that arrives: sent, and not repeated', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.behave({ send: { afterMs: 1000 } })
  const { key } = await board.createTicket('Arrived')
  await waitFor('message', () => board.t3.messages(DISPATCHER).length === 1)
  board.t3.endThread(DISPATCHER, 'archived_at')
  await board.ticketState(key, 'sent')
  await replaceDispatcher(board, 'second')
  await board.messages(0, 'second')
  await board.messages(1, DISPATCHER)
  await board.messages(0)
})

test('the exact text of a note, and two equal notes arrive in order and at once', async (t) => {
  const board = await dispatcherBoard(t)
  const { messages } = await note(board, 'The release waits.\n\nStart with the search.')
  assert.equal(messages.length, 1)
  assert.equal(
    withoutRef((await board.messages(1, DISPATCHER))[0]!),
    `Message from the orchestrator chat of Demo, for you as the dispatcher. The chat talks with the user.

The release waits.

Start with the search.

${LAST_LINE}
Reference: REF`,
  )
  // The next check of the watch is a minute away.
  for (const body of ['Same', 'Same', 'Last']) await note(board, body)
  const texts = (await board.messages(4, DISPATCHER)).slice(1).map((text) => text.split('\n\n')[1])
  assert.deepEqual(texts, ['Same', 'Same', 'Last'])
  await board.messages(0)
})

test('a note never overtakes an earlier one, and it does not wait for tickets', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.setPending(DISPATCHER, true)
  await note(board, 'A')
  await waitFor('a note that waits', () => board.row<{ waits: number }>('SELECT waits_for_input AS waits FROM messages').waits)
  await note(board, 'B')
  await sleep(500)
  await board.messages(0, DISPATCHER)
  board.t3.setPending(DISPATCHER, false)
  const bodies = async (count: number) => (await board.messages(count, DISPATCHER)).map((text) => text.split('\n\n')[1])
  assert.deepEqual(await bodies(2), ['A', 'B'])

  board.t3.behave({ send: { fail: 'before' }, turn: { status: 'completed' } })
  const sends = board.t3.calls('send').length
  await note(board, 'C')
  await note(board, 'D')
  // More than the attempts after which a ticket message fails.
  await waitFor('eight sends', () => board.t3.calls('send').length >= sends + 8)
  assert.deepEqual((await readDispatcher(board)).messages.slice(2).map(({ state }) => state === 'pending' || state === 'sending'), [true, true])
  assert.deepEqual(await board.notifications(), [])
  board.t3.behave({})
  assert.deepEqual(await bodies(4), ['A', 'B', 'C', 'D'])
})

test('without a dispatcher the chat gets everything as before', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const { key } = await board.createTicket('For the chat')
  await board.messages(1)
  const summary = (await board.state()).tickets.find((ticket: TicketSummary) => ticket.key === key)!
  assert.equal(summary.delivery!.state, 'sent')
  assert.equal((await board.state()).projects[0]!.dispatcher, null)
})

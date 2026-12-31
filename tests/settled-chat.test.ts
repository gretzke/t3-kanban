import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Delivery, OrchestratorInfo, Project, Question } from '../src/shared/types.ts'
import { DISPATCHER, dispatcherBoard } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, settle, waitFor, type Response } from './harness.ts'

/** A chat that is settled, archived or deleted in T3 Code gets nothing, and each message goes out once after the reopen. */

const SETTLED = 'The orchestrator chat is settled in T3 Code.'
const GONE = 'The orchestrator chat is archived or deleted.'

interface End {
  reason: 'settled' | 'gone'
  error: string
  retry: string
  set(board: Board, isEnded: boolean): void
}

const ENDS: Record<'settled' | 'archived' | 'deleted', End> = {
  settled: {
    reason: 'settled',
    error: SETTLED,
    retry: `${SETTLED} Reopen it there, or choose another chat.`,
    set: (board, isEnded) => board.t3.settle(CHAT, isEnded),
  },
  archived: {
    reason: 'gone',
    error: GONE,
    retry: `${GONE} Choose another chat.`,
    set: (board, isEnded) => board.t3.endThread(CHAT, 'archived_at', isEnded),
  },
  deleted: {
    reason: 'gone',
    error: GONE,
    retry: `${GONE} Choose another chat.`,
    set: (board, isEnded) => board.t3.endThread(CHAT, 'deleted_at', isEnded),
  },
}

const prefixes = (projects: Project[]) => projects.map(({ prefix }) => prefix)
const waitsFor = (error: string) => ({ state, reason, error: shown }: Delivery) =>
  state === 'pending' && reason === 'no_orchestrator' && shown === error
/** An agent that asks for the orchestrator chat makes the board look at once. */
const look = (board: Board) => board.agent<OrchestratorInfo>(CHAT, 'GET', '/agent/orchestrator')

for (const [name, { reason, error, retry, set }] of Object.entries(ENDS)) {
  for (const isKilled of name === 'settled' ? [false, true] : [false]) {
    test(`the chat is ${name}: all waits with the reason, and goes out once after the reopen${isKilled ? ', with SIGKILL' : ''}`, async (t) => {
      const board = await Board.create(t)
      await board.registerChat()
      await board.registerChat('gardener', GARDEN)
      const { key: known } = await board.createTicket('Known before')
      const { key: question } = await board.agent<Question>(CHAT, 'POST', '/agent/questions', { question: 'Which color?', options: ['Red', 'Blue'] })
      await board.messages(1)
      assert.deepEqual(prefixes((await board.state()).projects), ['DEMO', 'GP'])

      set(board, true)
      const project = await waitFor('the project without a chat', async () =>
        (await board.state()).projects.find(({ id, orchestrator }) => id === DEMO && orchestrator === null),
      )
      assert.deepEqual([project.inactiveOrchestrator!.id, project.inactiveOrchestrator!.reason], [CHAT, reason])
      assert.deepEqual(prefixes((await board.state()).projects), ['GP', 'DEMO'])
      assert.deepEqual(prefixes(await board.agent<Project[]>(null, 'GET', '/agent/projects')), ['GP', 'DEMO'])

      const { key: waiting } = await board.createTicket('Waits for the chat')
      await board.comment(known, 'A word about it')
      await board.web('PATCH', `/api/tickets/${known}`, { priority: 'urgent' })
      await board.web('POST', `/api/questions/${question}/answer`, { option: 1 })
      const expectWaiting = async () => {
        const deliveries = [
          (await board.ticket(waiting)).delivery,
          (await board.ticket(known)).delivery,
          (await board.ticket(known)).comments[0]!.delivery,
          (await board.question(question)).delivery,
        ]
        for (const delivery of deliveries) assert.ok(waitsFor(error)(delivery!), JSON.stringify(delivery))
        // Only the one from before, and no try of the others.
        assert.equal(board.t3.calls('send').length, 1)
        assert.deepEqual({ ...board.row<object>('SELECT SUM(failures) AS failures, SUM(attempts) AS attempts FROM messages') }, { failures: 0, attempts: 1 })
        assert.deepEqual(await board.notifications(), [])
      }
      await settle()
      await expectWaiting()
      const { id } = (await board.ticket(waiting)).delivery!
      const refused = await board.webRaw('POST', `/api/deliveries/${id}/retry`)
      assert.deepEqual([refused.status, errorOf(refused).message], [409, retry])
      if (isKilled) {
        await board.kill()
        await board.start()
        await settle()
        await expectWaiting()
      }

      set(board, false)
      const text = (await board.messages(3)).slice(1).join('\n')
      for (const part of [`- ${waiting} Waits for the chat`, 'A word about it', `Urgent: ${known}`, 'Answer: Blue']) {
        assert.equal(text.split(part).length, 2, part)
      }
      await board.ticketState(waiting, 'sent')
      assert.deepEqual(prefixes((await board.state()).projects), ['DEMO', 'GP'])
      assert.deepEqual(await board.notifications(), [])
    })
  }
}

/** The board looks only when it is about to send. */
const NO_TIMER = { chatCheckMs: 600_000 }

const facts = (board: Board) => ({ ...board.row<object>('SELECT state, attempts, failures FROM messages ORDER BY id DESC LIMIT 1') })

test('the chat is settled in the quiet time: nothing goes out', async (t) => {
  const board = await Board.create(t, { timing: { ...NO_TIMER, quietMs: 1000, quietMaxMs: 1000 } })
  await board.registerChat()
  const shows = board.t3.calls('show').length
  const { key } = await board.createTicket('Quiet')
  board.t3.settle(CHAT)
  await board.ticketDelivery(key, 'waits', waitsFor(SETTLED))
  await settle()
  assert.deepEqual([board.t3.calls('show').length, board.t3.calls('send').length], [shows, 0])
  board.t3.settle(CHAT, false)
  await look(board)
  await board.messages(1)
})

for (const fail of [undefined, 'before'] as const) {
  test(`the chat is settled during the check of the thread, which ${fail ? 'fails' : 'works'}: no send and no failure`, async (t) => {
    const board = await Board.create(t, { timing: NO_TIMER })
    await board.registerChat()
    const shows = board.t3.calls('show').length
    board.t3.behave({ show: { isHeld: true, ...(fail ? { fail } : {}) } })
    const { key } = await board.createTicket('Checked')
    await waitFor('the check', () => board.t3.calls('show').length > shows)
    board.t3.settle(CHAT)
    board.t3.behave({})
    await board.ticketDelivery(key, 'waits', waitsFor(SETTLED))
    await settle()
    assert.deepEqual([board.t3.calls('send').length, facts(board)], [0, { state: 'pending', attempts: 0, failures: 0 }])
    assert.deepEqual(await board.notifications(), [])
    board.t3.settle(CHAT, false)
    await look(board)
    await board.messages(1)
  })
}

/** Changes the database of the board while a send is held. */
function change(board: Board, sql: string): void {
  const database = new DatabaseSync(join(board.home, 'kanban.db'))
  database.exec(`PRAGMA busy_timeout=5000; ${sql}`)
  database.close()
}

const SENDS: Record<string, { end: 'settled' | 'archived'; attempt: number; isDue?: boolean; isKilled?: boolean }> = {
  'settled during the first send': { end: 'settled', attempt: 1 },
  'settled during the fifth send': { end: 'settled', attempt: 5 },
  'archived during the fifth send': { end: 'archived', attempt: 5 },
  'settled during the fifth send of a due ticket': { end: 'settled', attempt: 5, isDue: true },
  'settled during the fifth send, with a new start of the server': { end: 'settled', attempt: 5, isKilled: true },
}

for (const [name, { end, attempt, isDue, isKilled }] of Object.entries(SENDS)) {
  test(`the chat is ${name}, and it does not arrive: the attempt does not count`, async (t) => {
    const board = await Board.create(t)
    const { error, set } = ENDS[end]
    await board.registerChat()
    board.t3.behave({ send: { isHeld: true, fail: 'before' } })
    const fields = isDue ? { status: 'backlog', startAt: new Date(Date.now() + 300).toISOString() } : {}
    const { key } = await board.createTicket('Last try', fields)
    await waitFor('the send', () => board.t3.calls('send').length === 1)
    change(board, `UPDATE messages SET attempts = ${attempt}; UPDATE starts SET sends = ${attempt}`)
    set(board, true)
    if (isKilled) await board.kill()
    board.t3.behave({})
    if (isKilled) await board.start()
    await board.ticketDelivery(key, 'waits', waitsFor(error))
    await settle()
    assert.deepEqual([board.t3.calls('send').length, facts(board)], [1, { state: 'pending', attempts: attempt - 1, failures: 0 }])
    if (isDue) assert.equal(board.row<{ sends: number }>('SELECT sends FROM starts').sends, attempt - 1)
    assert.deepEqual(await board.notifications(), [])
    assert.equal((await board.ticket(key)).lateSince, null)
    set(board, false)
    await board.messages(1)
    await board.ticketState(key, 'sent')
  })
}

test('the user settles the chat during the last send and chooses another one: that one gets the ticket', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  board.t3.behave({ send: { isHeld: true, fail: 'before' } })
  const { key } = await board.createTicket('Handed on')
  await waitFor('the send', () => board.t3.calls('send').length === 1)
  change(board, 'UPDATE messages SET attempts = 5')
  board.t3.settle(CHAT)
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: 'second' })
  board.t3.behave({})
  await board.ticketState(key, 'sent')
  await board.messages(1, 'second')
  await board.messages(0)
  assert.deepEqual(await board.notifications(), [])
})

test('the chat is settled during the fifth send to its dispatcher, and it does not arrive: the attempt does not count', async (t) => {
  const board = await dispatcherBoard(t)
  board.t3.behave({ send: { isHeld: true, fail: 'before' } })
  const { key } = await board.createTicket('Last try')
  await waitFor('the send', () => board.t3.calls('send').length === 1)
  change(board, 'UPDATE messages SET attempts = 5')
  board.t3.settle(CHAT)
  board.t3.behave({ turn: { status: 'completed' } })
  await board.ticketDelivery(key, 'waits or failed', ({ state }) => state === 'pending' || state === 'failed')
  await settle()
  assert.ok(waitsFor(SETTLED)((await board.ticket(key)).delivery!))
  assert.deepEqual([board.t3.calls('send').length, facts(board)], [1, { state: 'pending', attempts: 4, failures: 0 }])
  assert.deepEqual(await board.notifications(), [])
  board.t3.settle(CHAT, false)
  await board.messages(1, DISPATCHER)
  await board.ticketState(key, 'sent')
  await board.messages(0)
})

/** A ticket whose five sends failed. The board reads the state of the chat only when something happens. */
async function failedTicket(t: TestContext): Promise<{ board: Board; key: string; retry: () => Promise<Response> }> {
  const board = await Board.create(t, { timing: NO_TIMER })
  await board.registerChat()
  board.t3.behave({ send: { isHeld: true, fail: 'before' } })
  const { key } = await board.createTicket('Try again')
  await waitFor('the send', () => board.t3.calls('send').length === 1)
  change(board, 'UPDATE messages SET attempts = 5')
  board.t3.behave({})
  const { id } = await board.ticketState(key, 'failed')
  return { board, key, retry: () => board.webRaw('POST', `/api/deliveries/${id}/retry`) }
}

test('a Retry directly after the settle is refused with the reason', async (t) => {
  const { board, key, retry } = await failedTicket(t)
  board.t3.settle(CHAT)
  const refused = await retry()
  assert.deepEqual([refused.status, errorOf(refused).message], [409, ENDS.settled.retry])
  assert.equal((await board.ticket(key)).delivery!.state, 'failed')
  // The refusal keeps the state that it read.
  assert.equal((await board.state()).projects.find(({ id }) => id === DEMO)!.inactiveOrchestrator!.reason, 'settled')
  await board.messages(0)
})

test('a Retry directly after the reopen sends the message', async (t) => {
  const { board, key, retry } = await failedTicket(t)
  board.t3.settle(CHAT)
  await look(board)
  board.t3.settle(CHAT, false)
  assert.equal((await retry()).status, 200)
  await board.messages(1)
  await board.ticketState(key, 'sent')
})

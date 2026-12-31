import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Delivery } from '../src/shared/types.ts'
import { Board, CHAT, DEMO, errorOf, settle, waitFor } from './harness.ts'

/** Fills the process limit of t3, so that the next call has to wait. */
async function occupyT3(board: Board): Promise<() => Promise<void>> {
  const before = board.t3.calls('list').length
  board.t3.behave({ list: { beforeMs: 2500 } })
  const lists = Array.from({ length: 3 }, () => board.webRaw('GET', `/api/projects/${DEMO}/threads`))
  await waitFor('three lists', () => board.t3.calls('list').length === before + 3)
  return async () => void (await Promise.all(lists))
}

/** A child that ended stays in the list as a zombie, because the stopped server does not collect it. */
function hasRunningChild(pid: number): boolean {
  const { stdout } = spawnSync('/bin/ps', ['-ax', '-o', 'ppid=,stat='], { encoding: 'utf8' })
  return stdout.split('\n').some((line) => {
    const [parent, state] = line.trim().split(/\s+/)
    return parent === String(pid) && !state!.startsWith('Z')
  })
}

const messageState = (board: Board) => board.row<{ state: string }>('SELECT state FROM messages').state

test('SIGKILL during the quiet time: the message arrives once after the restart', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 2000, quietMaxMs: 2000 } })
  await board.registerChat()
  const { key } = await board.createTicket('Quiet')
  await board.kill()
  await board.start()
  await board.messages(1)
  await board.ticketState(key, 'sent')
})

for (const [moment, behavior] of Object.entries({
  'before the message arrives': { beforeMs: 1200 },
  'between the arrival and the end of t3': { afterMs: 1200 },
})) {
  test(`SIGKILL ${moment}: the message arrives once`, async (t) => {
    const board = await Board.create(t)
    await board.registerChat()
    board.t3.behave({ send: behavior })
    const { key } = await board.createTicket('Crash')
    await waitFor('send', () => board.t3.calls('send').length === 1)
    if ('afterMs' in behavior) await waitFor('message', () => board.t3.messages(CHAT).length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    await board.ticketState(key, 'sent')
    await board.messages(1)
  })
}

test('SIGKILL between the end of t3 and the save: the message arrives once', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { afterMs: 1000 } })
  const { key } = await board.createTicket('Not saved')
  await waitFor('message', () => board.t3.messages(CHAT).length === 1)
  process.kill(board.pid, 'SIGSTOP')
  await waitFor('end of t3', () => !hasRunningChild(board.pid))
  await board.kill()
  assert.equal(messageState(board), 'sending')
  board.t3.behave({})
  await board.start()
  await board.ticketState(key, 'sent')
  await board.messages(1)
})

test('SIGKILL before t3 reads a long message: it arrives once and complete', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { readMs: 1500 } })
  const { key } = await board.createTicket('Long', { status: 'backlog' })
  const bodies = ['a', 'b'].map((letter) => letter.repeat(40_000))
  for (const body of bodies) await board.comment(key, body)
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await board.kill()
  board.t3.behave({})
  await board.start()
  await waitFor('sent', () => messageState(board) === 'sent')
  const [message] = await board.messages(1)
  for (const body of bodies) assert.ok(message!.includes(body))
  assert.ok(message!.includes(board.firstRef()))
})

test('the server removes a message file that a crash left behind', async (t) => {
  const board = await Board.create(t)
  await board.kill()
  const left = join(board.home, 'run/message-left.txt')
  writeFileSync(left, 'text of the user')
  await board.start()
  assert.ok(!existsSync(left))
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 1000 } })
  await board.createTicket('No file')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  assert.ok(!readdirSync(join(board.home, 'run')).some((name) => name.startsWith('message-')))
  await board.messages(1)
})

test('SIGTERM between the check and the send: nothing is sent before the restart', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const shows = board.t3.calls('show').length
  board.t3.behave({ show: { beforeMs: 1000 } })
  const { key } = await board.createTicket('Stopped')
  await waitFor('check', () => board.t3.calls('show').length === shows + 1)
  await board.kill('SIGTERM')
  assert.equal(messageState(board), 'pending')
  assert.equal(board.t3.calls('send').length, 0)
  board.t3.behave({})
  await board.start()
  await board.ticketState(key, 'sent')
  await board.messages(1)
})

test('SIGTERM during a send: the message arrives once', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 1000 } })
  const { key } = await board.createTicket('Stopped')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await board.kill('SIGTERM')
  assert.equal(messageState(board), 'sent')
  board.t3.behave({})
  await board.start()
  await board.ticketState(key, 'sent')
  await board.messages(1)
})

test('a board message that waits for its next try holds back the next one', async (t) => {
  const board = await Board.create(t, { timing: { retry1Ms: 3000 } })
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  const first = await board.createTicket('First')
  await board.ticketDelivery(first.key, 'failed once', ({ state, error }) => state === 'pending' && error !== null)
  board.t3.behave({})
  const second = await board.createTicket('Second')
  await settle()
  assert.equal(board.t3.calls('send').length, 1)
  const { delivery } = await board.ticket(second.key)
  assert.equal(delivery!.state, 'pending')
  assert.notEqual(delivery!.id, (await board.ticket(first.key)).delivery!.id)
  const [one, two] = await board.messages(2)
  assert.match(one!, /Tickets in Todo:\n- DEMO-1 First\n\n/)
  assert.match(two!, /Tickets in Todo:\n- DEMO-2 Second\n\n/)
})

test('a notification follows the tickets that are left in the message, and goes without any', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 1500, quietMaxMs: 60_000 } })
  await board.registerChat()
  board.t3.behave({ show: { fail: 'before' } })
  const keys: string[] = []
  for (const title of ['A', 'B', 'C']) keys.push((await board.createTicket(title)).key)
  const [a, b, c] = keys as [string, string, string]
  await waitFor('notification', async () => (await board.notifications()).length === 1)
  const shown = async () => {
    const [{ ticketKey, title, readAt } = assert.fail('no notification'), ...others] = await board.notifications()
    assert.equal(others.length, 0)
    return [ticketKey, title, readAt === null]
  }
  assert.deepEqual(await shown(), [a, `${a} A`, true])
  await board.move(a, 'backlog')
  assert.deepEqual(await shown(), [b, `${b} B`, true])
  await board.web('DELETE', `/api/tickets/${b}`)
  assert.deepEqual(await shown(), [c, `${c} C`, true])
  await board.move(c, 'backlog')
  assert.deepEqual(await board.notifications(), [])
  assert.equal(messageState(board), 'cancelled')
})

test('the notification of an uncertain message survives the delete of its first ticket', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 1500, quietMaxMs: 60_000 } })
  await board.registerChat()
  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
  board.t3.behave({ send: { fail: 'after' } })
  const first = await board.createTicket('First')
  const second = await board.createTicket('Second')
  await board.ticketState(second.key, 'uncertain')
  await board.web('DELETE', `/api/tickets/${first.key}?force=1`)
  const [notification] = await board.notifications()
  assert.deepEqual([notification!.ticketKey, notification!.readAt], [second.key, null])
})

test('an uncertain message stays reachable when the ticket left Todo during the send', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
  board.t3.behave({ send: { beforeMs: 1000, fail: 'after' } })
  const { key } = await board.createTicket('Moved')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  await board.move(key, 'backlog')
  assert.equal((await board.ticket(key)).delivery, null)
  const { id } = await board.ticketState(key, 'uncertain')
  assert.equal((await board.webRaw('DELETE', `/api/tickets/${key}`)).status, 409)
  await board.web('POST', `/api/deliveries/${id}/resolve`)
  assert.equal((await board.ticket(key)).delivery, null)
  await board.web('DELETE', `/api/tickets/${key}`)
  await board.messages(1)
})

test('a delete during the wait for t3 stops the message', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 1, quietMaxMs: 1 } })
  await board.registerChat()
  const release = await occupyT3(board)
  const { key } = await board.createTicket('Deleted')
  await sleep(300)
  await board.web('DELETE', `/api/tickets/${key}?force=1`)
  await release()
  await settle()
  assert.equal(board.t3.calls('send').length, 0)
})

test('a T3 request that opens during the wait for t3 holds the message', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 1, quietMaxMs: 1 } })
  await board.registerChat()
  const release = await occupyT3(board)
  const { key } = await board.createTicket('Waits')
  await sleep(300)
  board.t3.setPending(CHAT, true)
  await release()
  const waiting = await board.ticketDelivery(key, 'waiting', ({ reason }) => reason === 'thread_input')
  assert.deepEqual([waiting.state, waiting.error], ['pending', null])
  await settle()
  assert.equal(board.t3.calls('send').length, 0)
  assert.deepEqual(await board.notifications(), [])
  await board.web('POST', `/api/deliveries/${waiting.id}/retry`)
  await board.ticketDelivery(key, 'waiting again', ({ reason }) => reason === 'thread_input')
  board.t3.setPending(CHAT, false)
  await board.messages(1)
})

test('a ticket that leaves Todo during a send that fails gets no second try', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
  const { key } = await board.createTicket('Changed my mind')
  await waitFor('send', () => board.t3.calls('send').length === 1)
  assert.equal((await board.webRaw('DELETE', `/api/tickets/${key}`)).status, 409)
  await board.move(key, 'backlog')
  await waitFor('cancelled', () => messageState(board) === 'cancelled')
  await settle()
  assert.equal(board.t3.calls('send').length, 1)
})

test('while t3 fails the message waits with one notification, and arrives later', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const shows = board.t3.calls('show').length
  board.t3.behave({ show: { fail: 'before' } })
  const { key } = await board.createTicket('Patient')
  await waitFor('four tries', () => board.t3.calls('show').length >= shows + 5)
  const { delivery } = await board.ticket(key)
  assert.equal(delivery!.state, 'pending')
  assert.match(delivery!.error!, /failed before the effect/)
  const [notification, ...others] = await board.notifications()
  assert.equal(others.length, 0)
  assert.equal(notification!.kind, 'delivery_failed')
  assert.equal(notification!.ticketKey, key)
  assert.equal(notification!.title, `${key} Patient`)
  assert.equal(notification!.body, `Not delivered: ${delivery!.error}`)
  assert.equal(notification!.readAt, null)
  board.t3.behave({})
  await board.messages(1)
  assert.deepEqual(await board.notifications(), [])
})

test('a notification that the user deleted does not come back while t3 fails', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ show: { fail: 'before' } })
  await board.createTicket('Patient')
  const [notification] = await waitFor('notification', async () => {
    const list = await board.notifications()
    return list.length > 0 ? list : null
  })
  await board.web('DELETE', `/api/notifications/${notification!.id}`)
  const shows = board.t3.calls('show').length
  await waitFor('three more tries', () => board.t3.calls('show').length >= shows + 4)
  assert.deepEqual(await board.notifications(), [])
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM notifications').count, 1)
})

test('a new ticket does not end the wait after a failure, and joins the message', async (t) => {
  const board = await Board.create(t, { timing: { retry1Ms: 3000 } })
  await board.registerChat()
  board.t3.behave({ show: { fail: 'before' } })
  const { key } = await board.createTicket('First')
  await board.ticketDelivery(key, 'failed once', ({ error }) => error !== null)
  board.t3.behave({})
  const nextTry = () => board.row<{ next_try_at: string }>('SELECT next_try_at FROM messages').next_try_at
  const planned = nextTry()
  await board.createTicket('Second')
  assert.equal(nextTry(), planned)
  assert.match((await board.messages(1))[0]!, /- DEMO-1 First\n- DEMO-2 Second\n/)
})

test('five failed sends end the tries, and a retry first looks for a late arrival', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  const late = await board.createTicket('Late')
  const { id } = await board.ticketState(late.key, 'failed')
  assert.equal(board.t3.calls('send').length, 5)
  assert.equal((await board.notifications()).length, 1)

  // A failed message does not hold back the next one.
  board.t3.behave({})
  const next = await board.createTicket('Next')
  await board.ticketState(next.key, 'sent')

  board.t3.addMessage(CHAT, `Reference: ${board.firstRef()}`)
  await board.web('POST', `/api/deliveries/${id}/retry`)
  await board.ticketState(late.key, 'sent')
  await board.messages(2)
  assert.deepEqual(await board.notifications(), [])
  const again = await board.webRaw('POST', `/api/deliveries/${id}/retry`)
  assert.equal(again.status, 409)
  assert.match(errorOf(again).message, /^The message is sent, /)
})

test('without the T3 database a message is uncertain after a crash, and the user decides', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const hidden = `${board.t3.t3Database}.away`
  board.t3.behave({ send: { afterMs: 800 } })
  const { key } = await board.createTicket('Unclear')
  await waitFor('message', () => board.t3.messages(CHAT).length === 1)
  await board.kill()
  renameSync(board.t3.t3Database, hidden)
  board.t3.behave({})
  await board.start()
  const { id } = await board.ticketState(key, 'uncertain')
  await board.messages(1)
  assert.equal((await board.webRaw('DELETE', `/api/tickets/${key}`)).status, 409)
  await board.move(key, 'backlog')
  await board.move(key, 'todo')
  assert.equal((await board.ticket(key)).delivery!.id, id)

  await board.web('POST', `/api/deliveries/${id}/retry`)
  await board.ticketState(key, 'sent')
  await board.messages(2)

  board.t3.behave({ send: { fail: 'after' } })
  const second = await board.createTicket('Also unclear')
  const uncertain = await board.ticketState(second.key, 'uncertain')
  assert.deepEqual((await board.notifications()).map(({ ticketKey }) => ticketKey), [second.key])
  const resolved = await board.web<Delivery>('POST', `/api/deliveries/${uncertain.id}/resolve`)
  assert.equal(resolved.state, 'sent')
  assert.deepEqual(await board.notifications(), [])
  await board.messages(3)
  assert.equal((await board.webRaw('POST', `/api/deliveries/${uncertain.id}/resolve`)).status, 409)
})

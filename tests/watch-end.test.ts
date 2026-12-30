import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { minutesAgo } from './fake-agents.ts'
import { CHAT, DEMO, waitFor } from './harness.ts'
import { change, errorOf, hideT3, logLines, stateIs, states, waitsForInput, watchBoard } from './watch-board.ts'

/** Stalls that end before the send, and a T3 Code database that is away or does not match. */

test('stalls that end while the message waits are not in it, and without any there is no message', async (t) => {
  const board = await watchBoard(t)
  const { agents } = board.t3
  board.t3.setPending(CHAT, true)
  const ids = ['activity', 'work', 'request', 'limit', 'ended', 'archived']
  const runs = ids.map((id) => agents.addRunning({ id, parent: CHAT }, minutesAgo(23)))
  await waitsForInput(board)
  agents.addItem('activity', { at: minutesAgo(-60) })
  agents.addItem('work', { type: 'command_execution', status: 'running', at: minutesAgo(-60) })
  agents.addRequest('request')
  agents.setLimit('limit', runs[3]!, minutesAgo(-60))
  agents.endRun(runs[4]!, minutesAgo(0))
  board.t3.endThread('archived', 'archived_at')
  board.t3.setPending(CHAT, false)
  await stateIs(board, 'cancelled')
  await board.messages(0)

  board.t3.setPending(CHAT, true)
  agents.addRunning({ id: 'other', parent: CHAT }, minutesAgo(23))
  await stateIs(board, 'cancelled,pending')
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: 'second' })
  board.t3.setPending(CHAT, false)
  await stateIs(board, 'cancelled,cancelled')
  await board.messages(0)
  await board.messages(0, 'second')
})

test('a stall that waits does not hold back a ticket or a comment, and arrives when T3 can be read', async (t) => {
  const board = await watchBoard(t, { quietMs: 1000, quietMaxMs: 1000 })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await stateIs(board, 'pending')
  const bringBack = hideT3(board)
  await waitFor('a held message', () => errorOf(board) !== null)
  const { key } = await board.createTicket('Unrelated')
  await board.ticketState(key, 'sent')
  await board.comment(key, 'Look at this')
  const [ticket, comment] = await board.messages(2)
  assert.match(ticket!, /^New on the kanban board of Demo\.\n\nTickets in Todo:\n- DEMO-1 Unrelated\n\nRead a ticket/)
  assert.match(comment!, /Comment from the user on DEMO-1:\nLook at this/)
  assert.equal(states(board), 'pending,sent,sent')
  bringBack()
  const messages = await board.messages(3)
  assert.match(messages[2]!, /^Agents without activity:/)
  assert.deepEqual(await board.notifications(), [])
  assert.equal((await board.ticket(key)).delivery!.state, 'sent')
})

const P = 'orchestration_v2_projection_'

for (const [name, sql] of Object.entries({
  'a missing table': `DROP TABLE ${P}provider_turns`,
  'a missing column': `ALTER TABLE ${P}threads DROP COLUMN active_provider_thread_id`,
  'a missing index of the threads': `DROP INDEX ${P}threads_root_thread_idx`,
  'a missing index of the events': 'DROP INDEX idx_orch_events_stream_sequence',
  'an unknown status': `UPDATE ${P}runs SET status = 'paused' WHERE thread_id = 'agent'`,
})) {
  test(`${name} turns the watch off with one log line, and the board works`, async (t) => {
    const board = await watchBoard(t)
    board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
    board.t3.setPending(CHAT, true)
    await waitsForInput(board)
    change(board, sql)
    await stateIs(board, 'cancelled')
    board.t3.setPending(CHAT, false)
    const { key } = await board.createTicket('Unrelated')
    await board.ticketState(key, 'sent')
    await sleep(500)
    await board.messages(1)
    assert.equal(logLines(board, 'agents.off').length, 1)
  })
}

test('a T3 database without the tables of the agents: one log line. One that is away: none, and the watch goes on', async (t) => {
  const board = await watchBoard(t)
  const bringBack = hideT3(board)
  await sleep(1000)
  assert.equal(logLines(board, 'agents.off').length, 0)
  bringBack()
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await board.messages(1)

  await board.kill()
  const tables = ['provider_threads', 'provider_turns', 'runtime_requests'].map((table) => `DROP TABLE ${P}${table};`)
  change(board, `${tables.join('')} DROP TABLE orchestration_events; DELETE FROM ${P}threads WHERE thread_id = 'agent'`)
  await board.start()
  await waitFor('the log line', () => logLines(board, 'agents.off').length === 1)
  const { key } = await board.createTicket('Unrelated')
  await board.ticketState(key, 'sent')
  await sleep(500)
  assert.equal(logLines(board, 'agents.off').length, 1)
})

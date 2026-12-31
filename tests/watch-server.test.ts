import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { minutesAgo } from './fake-agents.ts'
import { CHAT, waitFor } from './harness.ts'
import { ALL_TIMES_MS, change, errorOf, hideT3, logLines, stateIs, states, watchBoard } from './watch-board.ts'

/** Each stall gives one message, also after a crash and after a send that is not clear. */

test('an agent of each kind gives one message on an idle board, also after a crash', async (t) => {
  const board = await watchBoard(t, { agentBusyMs: 800, quietMs: 3000, quietMaxMs: 3000 })
  const { agents } = board.t3
  agents.add({ id: 'start', parent: CHAT, title: 'Fix the login' })
  agents.addRun('start', { status: 'queued', requestedAt: minutesAgo(12) })
  agents.addRunning({ id: 'quiet', parent: CHAT, title: 'Owner: search' }, minutesAgo(23))
  agents.addRunning({ id: 'child', parent: 'quiet', title: 'Tests for search' }, minutesAgo(25))
  agents.addRunning({ id: 'busy', parent: CHAT, title: 'Long build' }, minutesAgo(400))
  agents.addItem('busy', { type: 'command_execution', status: 'running', at: minutesAgo(390) })
  const lost = agents.addRunning({ id: 'lost', parent: CHAT, title: 'Owner: export' }, minutesAgo(9))
  agents.endRun(lost, minutesAgo(8), { tasks: ['build'] })
  agents.setTasks('lost', [], minutesAgo(6))
  agents.addRunning({ id: 'fine', parent: CHAT, title: 'Works' }, minutesAgo(-60))

  const [message] = await board.messages(1)
  const [head, ...lines] = message!.split('\n\n')[0]!.split('\n')
  assert.equal(head, 'Agents without activity:')
  assert.deepEqual(lines.sort(), [
    '- "Fix the login" did not start for 12 min. Thread: start',
    '- "Long build" shows no activity for 390 min. Thread: busy',
    '- "Owner: export" ended its turn to wait for a background task. The task is gone for 6 min, and nothing woke the agent. Thread: lost',
    '- "Owner: search" shows no activity for 23 min. Thread: quiet',
    '- "Tests for search" (started by "Owner: search") shows no activity for 25 min. Thread: child',
  ])
  assert.match(message!, /`[^`]*kanban agents`.*\n\nThe kanban board sent this message\. The user did not write it\.\nDo the work and update the board\. Then end the turn with one short sentence\. The board shows the rest\.\nReference: kb-/)
  await stateIs(board, 'sent')
  await board.kill()
  await board.start()
  await sleep(ALL_TIMES_MS)
  // A second message would still wait for its quiet time.
  assert.equal(states(board), 'sent')
  await board.messages(1)
  assert.deepEqual(await board.notifications(), [])
  assert.deepEqual((await board.state()).tickets, [])
})

for (const [moment, behavior] of Object.entries({
  'before the message arrives': { beforeMs: 1200 },
  'between the arrival and the end of t3': { afterMs: 1200 },
})) {
  test(`SIGKILL ${moment}: one message about the stall`, async (t) => {
    const board = await watchBoard(t)
    board.t3.behave({ send: behavior })
    board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
    await waitFor('send', () => board.t3.calls('send').length === 1)
    if ('afterMs' in behavior) await waitFor('message', () => board.t3.messages(CHAT).length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    await stateIs(board, 'sent')
    await sleep(ALL_TIMES_MS)
    await board.messages(1)
  })
}

test('SIGKILL before the send: one message about the stall', async (t) => {
  const board = await watchBoard(t, { quietMs: 1000, quietMaxMs: 1000 })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await stateIs(board, 'pending')
  await board.kill()
  await board.start()
  await board.messages(1)
  await sleep(ALL_TIMES_MS)
  await board.messages(1)
})

test('a background task that is gone while the server is off gives one message, also after a crash', async (t) => {
  const board = await watchBoard(t)
  const { agents } = board.t3
  const run = agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(9))
  agents.endRun(run, minutesAgo(8), { tasks: ['build'] })
  await board.messages(0)
  await board.kill()
  agents.setTasks('agent', [], minutesAgo(7))
  await board.start()
  const [message] = await board.messages(1)
  assert.match(message!, /The task is gone for 7 min/)
  await board.kill()
  await board.start()
  await sleep(ALL_TIMES_MS)
  await board.messages(1)

  const second = agents.addRun('agent', { status: 'running', startedAt: minutesAgo(3) })
  agents.endRun(second, minutesAgo(2), { tasks: ['test'] })
  agents.setTasks('agent', [], minutesAgo(1))
  await board.messages(2)
})

test('an unknown result: the message waits until the T3 database is back, and arrives once', async (t) => {
  const board = await watchBoard(t)
  board.t3.behave({ send: { afterMs: 800, fail: 'after' } })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await waitFor('message', () => board.t3.messages(CHAT).length === 1)
  const bringBack = hideT3(board)
  await waitFor('unknown arrival', () => states(board) === 'pending' && /not known/.test(errorOf(board) ?? ''))
  await sleep(1000)
  await board.kill()
  await board.start()
  await sleep(1000)
  assert.deepEqual([states(board), board.t3.calls('send').length], ['pending', 1])
  bringBack()
  await stateIs(board, 'sent')
  await sleep(ALL_TIMES_MS)
  await board.messages(1)
  assert.deepEqual(await board.notifications(), [])
})

test('an unknown result and a T3 database that does not match: one message after the repair', async (t) => {
  const board = await watchBoard(t)
  board.t3.behave({ send: { afterMs: 800, fail: 'after' } })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await waitFor('message', () => board.t3.messages(CHAT).length === 1)
  const bringBack = hideT3(board)
  await waitFor('unknown arrival', () => states(board) === 'pending' && /not known/.test(errorOf(board) ?? ''))
  // The table of the messages is gone too, so that the arrival stays unknown.
  const tables = ['messages', 'provider_turns'].map((table) => `orchestration_v2_projection_${table}`)
  const rename = (from: string, to: string) =>
    change(board, tables.map((table) => `ALTER TABLE ${table}${from} RENAME TO ${table}${to};`).join(''))
  bringBack()
  rename('', '_new')
  await waitFor('the log line', () => logLines(board, 'agents.off').length === 1)
  await sleep(1000)
  assert.equal(states(board), 'pending')
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM agent_stalls').count, 1)
  await board.kill()
  rename('_new', '')
  await board.start()
  await stateIs(board, 'sent')
  await sleep(ALL_TIMES_MS)
  assert.equal(states(board), 'sent')
  await board.messages(1)
})

test('a send that did not arrive waits while the watch is off', async (t) => {
  const board = await watchBoard(t)
  board.t3.behave({ send: { fail: 'before' } })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await waitFor('a send', () => board.t3.calls('send').length > 0)
  change(board, 'DROP INDEX orchestration_v2_projection_threads_root_thread_idx')
  await waitFor('the log line', () => logLines(board, 'agents.off').length === 1)
  await sleep(500)
  const sends = board.t3.calls('send').length
  const held = logLines(board, 'message.held').length
  board.t3.behave({})
  await sleep(1000)
  assert.deepEqual([states(board), board.t3.calls('send').length], ['pending', sends])
  // One try for each wait, not one after the other.
  assert.ok(logLines(board, 'message.held').length - held <= 6)
  assert.equal(logLines(board, 'agents.off').length, 1)
})

test('sends that do not arrive: no limit, no notification, and one message when it works again', async (t) => {
  const board = await watchBoard(t)
  board.t3.behave({ send: { fail: 'before' } })
  board.t3.agents.addRunning({ id: 'agent', parent: CHAT }, minutesAgo(23))
  await waitFor('seven sends', () => board.t3.calls('send').length >= 7)
  board.t3.behave({})
  await board.messages(1)
  await stateIs(board, 'sent')
  assert.deepEqual(await board.notifications(), [])
})

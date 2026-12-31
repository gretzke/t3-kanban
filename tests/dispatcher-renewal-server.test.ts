import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { HandOverInfo } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { DISPATCHER, dispatcherBoard, handOverRaw, RENEW_COMMANDS, RENEW_TEXT } from './dispatcher-app.ts'
import { type Board, CHAT, errorOf, waitFor } from './harness.ts'

/** The renewal of a dispatcher on a real server. */

const DRIVERS = ['claudeAgent', 'codex'] as const

test('both commands renew, a second one changes nothing, and only the own work of the dispatcher refuses it', async (t) => {
  const board = await dispatcherBoard(t)
  const { agents } = board.t3
  agents.setDriver(DISPATCHER, 'codex')
  const run = async (command: string) => {
    const { code, stdout, stderr } = await runCli(board.home, ['dispatcher', command, '--project', 'DEMO'], { thread: DISPATCHER })
    return code === 0 ? stdout.trimEnd() : stderr.trimEnd()
  }
  // Nothing goes out before the end of the test.
  board.t3.setPending(DISPATCHER, true)
  agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, new Date().toISOString())
  agents.setTasks(DISPATCHER, ['server'], new Date().toISOString())
  assert.match(await run('renew'), /You still have a background task\./)
  agents.setTasks(DISPATCHER, [], new Date().toISOString())
  agents.addRun(DISPATCHER, { status: 'running' })
  const queued = agents.addRun(DISPATCHER, { status: 'queued' })
  assert.match(await run('renew'), /One more message is on its way to you\./)
  agents.endRun(queued, new Date().toISOString())
  assert.equal(await run('renew'), RENEW_TEXT)
  assert.equal(await run('hand-over'), RENEW_TEXT)
  // Its own background task cannot refuse the second one.
  agents.setTasks(DISPATCHER, ['server'], new Date().toISOString())
  const response = await handOverRaw(board)
  assert.equal(response.status, 200)
  const info = JSON.parse(response.body.toString()) as HandOverInfo
  assert.deepEqual([info.instructions, info.handedOverAt], [RENEW_TEXT, null])
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM messages').count, 2)
  const other = await handOverRaw(board, CHAT)
  assert.deepEqual([other.status, errorOf(other).message], [403, 'Only the dispatcher of Demo can hand over.'])
  board.t3.setPending(DISPATCHER, false)
  assert.equal((await board.messages(2, DISPATCHER))[0], '/compact')
  await board.messages(0)
})

/* A crash of the server at each point. */

const COMPLETED = { turn: { status: 'completed' } }
/** The command dies with the server before or after its effect. */
const CUTS = {
  'does not arrive': { beforeMs: 1200, fail: 'before' },
  arrives: { afterMs: 1200 },
} as const

const sendsOf = (board: Board, count: number) => waitFor(`send ${count}`, () => board.t3.calls('send').length === count)
const textsOf = (board: Board, count: number) => waitFor(`text ${count}`, () => board.t3.messages(DISPATCHER).length === count)

/** The command arrived, and the check of the thread before the first message waits. */
async function sendCommand(board: Board): Promise<void> {
  board.t3.behave({ send: { isHeld: true }, ...COMPLETED })
  assert.equal((await handOverRaw(board)).status, 200)
  await sendsOf(board, 1)
  const checks = board.t3.calls('show').length
  board.t3.behave({ show: { isHeld: true }, ...COMPLETED })
  await textsOf(board, 1)
  await waitFor('the check', () => board.t3.calls('show').length === checks + 1)
}

const MOMENTS: Record<string, (board: Board) => Promise<void>> = {
  'before the command': async (board) => {
    board.t3.setPending(DISPATCHER, true)
    await handOverRaw(board)
    await waitFor('the wait', () => board.row<{ waits: number }>("SELECT waits_for_input AS waits FROM messages WHERE news = 'clear'").waits)
  },
  'between both': sendCommand,
}
for (const [name, cut] of Object.entries(CUTS)) {
  MOMENTS[`during the command, which ${name}`] = async (board) => {
    board.t3.behave({ send: cut, ...COMPLETED })
    await handOverRaw(board)
    await sendsOf(board, 1)
    if ('afterMs' in cut) await textsOf(board, 1)
  }
  MOMENTS[`during the first message, which ${name}`] = async (board) => {
    await sendCommand(board)
    board.t3.behave({ send: cut, ...COMPLETED })
    await sendsOf(board, 2)
    if ('afterMs' in cut) await textsOf(board, 2)
  }
}

for (const driver of DRIVERS) {
  for (const [moment, reach] of Object.entries(MOMENTS)) {
    test(`${driver}, SIGKILL ${moment}: each message arrives once and in order`, async (t) => {
      const board = await dispatcherBoard(t)
      board.t3.agents.setDriver(DISPATCHER, driver)
      await reach(board)
      const { key } = await board.createTicket('Waits')
      await board.kill()
      board.t3.behave(COMPLETED)
      board.t3.setPending(DISPATCHER, false)
      await board.start()
      await board.ticketState(key, 'sent')
      await sleep(800)
      const [command, first, ticket, ...others] = await board.messages(3, DISPATCHER)
      assert.match(command!, RENEW_COMMANDS[driver])
      assert.ok(first!.startsWith('You are the dispatcher of Demo.'))
      assert.match(ticket!, new RegExp(`- ${key} Waits`))
      assert.deepEqual(others, [])
      await board.messages(0)
      assert.deepEqual(await board.notifications(), [])
    })
  }
}

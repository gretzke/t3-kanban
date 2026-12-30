import assert from 'node:assert/strict'
import { renameSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HUMAN } from '../src/server/app.ts'
import { archiveTicket, restoreTicket } from '../src/server/archive.ts'
import { loadConfig, type Config } from '../src/server/config.ts'
import { createConnection } from '../src/server/connection.ts'
import { setOrchestrator } from '../src/server/orchestrator.ts'
import { retryDelivery } from '../src/server/outbox.ts'
import { refreshProjects } from '../src/server/projects.ts'
import { stepBeforeRepeat, stepOf, type StartFacts } from '../src/server/start-step.ts'
import type { Turn } from '../src/server/t3-db.ts'
import { addComment, claimTicket, editTicket, moveTicket } from '../src/server/tickets.ts'
import { localTime } from '../src/shared/time.ts'
import type { FakeTurn } from './fake-t3-store.ts'
import { Board, CHAT, DEMO, GARDEN, settle, temporaryFolder, waitFor } from './harness.ts'
import { HOUR, MINUTE, ScheduleApp, until } from './schedule-app.ts'

const OFFLINE = 'This Mac has no internet connection. The board sends the message when it is back.'
const GONE = 'The orchestrator chat is archived or deleted.'
const LONG_AGO = () => new Date(Date.now() - 3 * HOUR).toISOString()

/* What to do about a started ticket. */

const ENDED = '2030-01-01T00:00:00.000Z'
const failed: Turn = { status: 'failed', endedAt: ENDED, hasStarted: true, isStopped: false, willResume: false, resetAt: null }
const facts = (fields: Partial<StartFacts>): StartFacts => ({
  sends: 1, arrivals: 1, sentAt: ENDED, turn: failed, chat: 'live', ...fields,
})
const step = (fields: Partial<StartFacts>, after = 24 * HOUR) =>
  stepOf(facts(fields), new Date(Date.parse(ENDED) + after))

test('the turn decides what happens next', () => {
  const turn = (fields: Partial<Turn>) => ({ turn: { ...failed, ...fields } })
  const cases: [Partial<StartFacts>, string][] = [
    [{ turn: null }, 'wait'],
    [{ turn: null, chat: 'gone' }, 'wait'],
    [turn({ status: 'completed' }), 'decided'],
    [{ ...turn({ status: 'completed' }), chat: 'gone' }, 'decided'],
    [turn({ status: 'rolled_back' }), 'decided'],
    [turn({ status: 'cancelled' }), 'decided'],
    [turn({ status: 'cancelled', hasStarted: false }), 'decided-and-late'],
    [{ ...turn({ status: 'completed' }), sends: 4 }, 'decided'],
    [{ ...turn({ status: 'completed' }), sends: 5 }, 'decided-and-late'],
    [{ ...turn({ isStopped: true }), sends: 5 }, 'decided'],
    [turn({ status: 'interrupted', isStopped: true }), 'decided'],
    [turn({ isStopped: true }), 'decided'],
    [{ ...turn({ isStopped: true, willResume: true }), sends: 5 }, 'decided'],
    [{ ...turn({ isStopped: true }), chat: 'gone' }, 'decided'],
    [turn({ status: 'running', isStopped: true }), 'wait'],
    ...['queued', 'preparing', 'starting', 'running', 'waiting'].flatMap((status): [Partial<StartFacts>, string][] => [
      [turn({ status }), 'wait'],
      [{ ...turn({ status }), chat: 'gone' }, 'wait'],
      [{ ...turn({ status }), sends: 5 }, 'wait'],
    ]),
    [turn({ status: 'interrupted' }), 'send'],
    [turn({}), 'send'],
    [{ chat: 'gone' }, 'send'],
    [turn({ willResume: true }), 'wait'],
    [{ ...turn({ willResume: true }), sends: 5 }, 'wait'],
    [{ turn: 'none', chat: 'gone' }, 'send'],
    [{ turn: 'none', chat: 'live' }, 'wait'],
    [{ turn: 'none', chat: null }, 'wait'],
    [turn({ status: 'a new status' }), 'wait'],
    [{ sends: 4 }, 'send'],
    [{ sends: 5 }, 'late'],
    [{ sends: 6 }, 'late'],
    [{ sends: 5, turn: 'none', chat: 'gone' }, 'late'],
  ]
  for (const [fields, expected] of cases) {
    assert.equal(step(fields), expected, JSON.stringify(fields))
    // Before a repeat only the limit is missing, because a Retry of the user goes over it.
    const last = stepBeforeRepeat(facts(fields), new Date(Date.parse(ENDED) + 24 * HOUR))
    assert.equal(last, expected === 'late' ? 'send' : expected, JSON.stringify(fields))
  }
})

test('the pauses grow, and a usage limit makes them longer', () => {
  for (const [index, minutes] of [1, 5, 30, 120].entries()) {
    for (const fields of [{}, { turn: 'none', chat: 'gone' }] as Partial<StartFacts>[]) {
      const now = { ...fields, arrivals: index + 1, sends: index + 1 }
      assert.equal(step(now, minutes * MINUTE - 1), 'wait')
      assert.equal(step(now, minutes * MINUTE), 'send')
    }
  }
  const limited = { turn: { ...failed, resetAt: new Date(Date.parse(ENDED) + 3 * HOUR).toISOString() } }
  assert.equal(step(limited, 3 * HOUR + 5 * MINUTE - 1), 'wait')
  assert.equal(step(limited, 3 * HOUR + 5 * MINUTE), 'send')
  const old = { turn: { ...failed, resetAt: new Date(Date.parse(ENDED) - 3 * HOUR).toISOString() } }
  assert.equal(step(old, MINUTE - 1), 'wait')
  assert.equal(step(old, MINUTE), 'send')
})

/* No start is missed. Each case ends in one claimed run. */

/** Far enough ahead for a slow Mac. */
const soon = (ms = 2500) => new Date(Date.now() + ms).toISOString()

/** The chat has the ticket in exactly this number of messages, and one claim ends the start. */
async function claimOnBoard(board: Board, key: string, messages: number, chat = CHAT): Promise<string[]> {
  const received = await board.messages(messages, chat)
  for (const message of received) assert.ok(message.includes(`- ${key} `), message)
  await board.agent(chat, 'POST', `/agent/tickets/${key}/claim`)
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM starts').count, 0)
  return received
}

test('the server is off at the time: the ticket starts after the next server start', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const { key } = await board.createTicket('Off', { startAt: soon() })
  await board.kill()
  await sleep(2700)
  assert.equal(board.t3.messages(CHAT).length, 0)
  await board.start()
  await claimOnBoard(board, key, 1)
})

test('the Mac sleeps at the time: the ticket starts after the wake', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const { key } = await board.createTicket('Asleep', { startAt: soon() })
  process.kill(board.pid, 'SIGSTOP')
  await sleep(2700)
  assert.equal(board.t3.messages(CHAT).length, 0)
  process.kill(board.pid, 'SIGCONT')
  await claimOnBoard(board, key, 1)
})

test('a sleep of 8 hours', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.create('Night', { startAt: world.now(HOUR) })
  await world.run(MINUTE)
  assert.equal(world.sends, 0)
  await world.run(8 * HOUR)
  assert.equal(world.sends, 1)
  world.claim(key)
  await world.runMinutes(3)
  assert.equal(world.sends, 1)
})

test('T3 Code is closed for 6 tries: no notification, and then one message', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.behave({ show: { fail: 'before' } })
  const key = world.scheduled('Closed')
  for (let index = 0; index < 6; index++) await world.run(6 * MINUTE)
  assert.equal(world.t3.calls('show').length, 6)
  assert.deepEqual([world.sends, world.starts], [0, 0])
  assert.deepEqual(world.notifications(), [])
  assert.match(world.ticket(key).delivery!.error!, /failed before the effect/)
  world.t3.behave({})
  await world.run(6 * MINUTE)
  assert.equal(world.sends, 1)
  world.claim(key)
  await world.run(HOUR)
  assert.equal(world.sends, 1)
})

test('offline at the time: the message waits without a failure', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  const key = world.scheduled('On the way')
  await world.runMinutes(4)
  const { status, delivery } = world.ticket(key)
  assert.deepEqual([status, delivery!.state, delivery!.error], ['todo', 'pending', OFFLINE])
  assert.deepEqual(world.app.db.get<object>('SELECT failures, attempts FROM messages')!, Object.assign(Object.create(null), { failures: 0, attempts: 0 }))
  assert.equal(world.sends, 0)
  world.isOnline = true
  await world.run(MINUTE)
  assert.equal(world.sends, 1)
  world.claim(key)
  await world.run(HOUR)
  assert.equal(world.sends, 1)
  assert.deepEqual(world.notifications(), [])
})

const failures: Record<string, (world: ScheduleApp) => void> = {
  'the connection drops between the check and the turn': (world) => world.endTurn('failed'),
  'T3 Code crashes': (world) => world.endTurn('interrupted'),
  'T3 Code restarts and its continuation fails': (world) => {
    world.endTurn('interrupted')
    world.t3.addTurn(CHAT, { status: 'failed', endedAt: world.now() }, 'restart')
  },
  'T3 Code resumes after a usage limit and fails again': (world) => {
    world.endTurn('failed', { resetAt: world.now(), willResume: true })
    world.t3.addTurn(CHAT, { status: 'failed', endedAt: world.now() }, 'limit')
  },
}
for (const [name, fail] of Object.entries(failures)) {
  test(`${name}: the ticket goes out again after a pause`, async (t) => {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    const key = world.scheduled('Again')
    const at = localTime(new Date(world.ticket(key).startAt!))
    await world.run(MINUTE)
    assert.equal(world.sends, 1)
    fail(world)
    await world.run(MINUTE - 1000)
    assert.equal(world.sends, 1)
    await world.run(1000)
    assert.equal(world.sends, 2)
    const [first, second] = world.t3.messages(CHAT)
    assert.ok(first!.includes(`- ${key} Again (start time ${at})\n`), first)
    assert.ok(second!.includes(`- ${key} Again (start time ${at}, message 2 because the turn before failed)\n`), second)
    world.claim(key)
    world.endTurn('failed')
    await world.run(HOUR)
    assert.equal(world.sends, 2)
    assert.deepEqual(world.notifications(), [])
  })
}

test('a usage limit: the message waits until five minutes after the reset', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Limited')
  await world.run(MINUTE)
  world.endTurn('failed', { resetAt: world.now(3 * HOUR) })
  await world.run(3 * HOUR + 4 * MINUTE)
  assert.equal(world.sends, 1)
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  world.claim(key)
  await world.run(5 * HOUR)
  assert.equal(world.sends, 2)
})

test('a failed turn on a board where nothing else happens', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.behave({ turn: { status: 'failed', endedAt: LONG_AGO() } })
  const { key } = await board.createTicket('Idle', { startAt: soon() })
  await waitFor('the first message', () => board.t3.messages(CHAT).length === 1)
  board.t3.behave({})
  await claimOnBoard(board, key, 2)
})

/* No second message. */

const quiet: Record<string, (world: ScheduleApp) => void> = {
  'the turn completed without a claim': (world) => world.endTurn('completed'),
  'the user stopped the turn': (world) => world.endTurn('interrupted', { stopped: true }),
  'the user stopped the turn, and it failed': (world) => world.endTurn('failed', { stopped: true }),
  'the user cancelled the turn': (world) => world.endTurn('cancelled'),
  'the turn runs': () => {},
  'the turn waits in the queue': (world) => world.t3.setTurn(CHAT, { status: 'queued' }),
  'T3 Code plans to resume after a usage limit': (world) => world.endTurn('failed', { resetAt: world.now(), willResume: true }),
  'T3 Code resumed after a usage limit': (world) => {
    world.endTurn('failed', { resetAt: world.now(), willResume: true })
    world.t3.addTurn(CHAT, { status: 'running' }, 'limit')
  },
  'T3 Code resumed after a usage limit and completed': (world) => {
    world.endTurn('failed', { resetAt: world.now(), willResume: true })
    world.t3.addTurn(CHAT, { status: 'completed', endedAt: world.now() }, 'limit')
  },
  'T3 Code continued after a restart and completed': (world) => {
    world.endTurn('interrupted')
    world.t3.addTurn(CHAT, { status: 'completed', endedAt: world.now() }, 'restart')
  },
}
for (const [name, act] of Object.entries(quiet)) {
  test(`no second message: ${name}`, async (t) => {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    world.scheduled('Once')
    await world.run(MINUTE)
    act(world)
    for (const wait of [MINUTE, HOUR, 5 * HOUR]) await world.run(wait)
    world.restart()
    for (const wait of [MINUTE, 5 * HOUR]) await world.run(wait)
    assert.deepEqual([world.sends, world.starts], [1, 0])
  })
}

for (const [name, turn] of Object.entries<FakeTurn>({
  'completed without a claim': { status: 'completed' },
  'stopped by the user': { status: 'interrupted', stopped: true },
})) {
  for (const column of ['archived_at', 'deleted_at'] as const) {
    test(`a turn ${name} stays decided when the chat gets ${column}, also if T3 Code forgets it`, async (t) => {
      const world = await ScheduleApp.open(t)
      world.registerChat()
      world.scheduled('Decided')
      await world.run(MINUTE)
      world.endTurn(turn.status, turn)
      await world.run(1000)
      world.t3.endThread(CHAT, column)
      world.t3.removeTurns(CHAT)
      for (const wait of [MINUTE, 5 * HOUR]) await world.run(wait)
      world.restart()
      for (const wait of [MINUTE, 5 * HOUR]) await world.run(wait)
      assert.deepEqual([world.sends, world.starts], [1, 0])
    })
  }
}

test('a turn that runs in an archived chat keeps the ticket', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.scheduled('Archived but running')
  await world.run(MINUTE)
  world.t3.endThread(CHAT, 'archived_at')
  for (const wait of [MINUTE, 5 * HOUR]) await world.run(wait)
  world.restart()
  await world.run(5 * HOUR)
  assert.deepEqual([world.sends, world.starts], [1, 0])
})

test('a turn that starts during the quiet time of the repeated message holds it back', async (t) => {
  const world = await ScheduleApp.open(t)
  world.app.config.timing.quietMs = 10_000
  world.app.config.timing.quietMaxMs = 30_000
  world.registerChat()
  const key = world.scheduled('Busy again')
  await world.run(MINUTE)
  await world.run(11_000)
  assert.equal(world.sends, 1)
  world.endTurn('failed')
  await world.run(MINUTE)
  world.t3.addTurn(CHAT, { status: 'running' })
  await world.run(11_000)
  await world.runMinutes(5)
  assert.equal(world.sends, 1)
  const { delivery } = world.ticket(key)
  assert.deepEqual([delivery!.state, delivery!.error], ['pending', null])
  world.endTurn('completed')
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
})

test('a claim between the failure and the next message ends it', async (t) => {
  const world = await ScheduleApp.open(t)
  world.app.config.timing.quietMs = 10_000
  world.app.config.timing.quietMaxMs = 30_000
  world.registerChat()
  const key = world.scheduled('Claimed')
  await world.run(MINUTE)
  await world.run(11_000)
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.equal(world.ticket(key).delivery!.state, 'pending')
  world.claim(key)
  await world.run(HOUR)
  assert.equal(world.sends, 1)
})

test('while the T3 database is not readable, no message goes out again and no chat starts', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.scheduled('Unreadable')
  await world.run(MINUTE)
  world.endTurn('failed')
  renameSync(world.t3.t3Database, `${world.t3.t3Database}.away`)
  for (const wait of [MINUTE, 5 * HOUR]) await world.run(wait)
  world.restart()
  await world.run(MINUTE)
  assert.deepEqual([world.sends, world.starts], [1, 0])
  renameSync(`${world.t3.t3Database}.away`, world.t3.t3Database)
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
})

/* Limits. */

test('a chat whose turns always fail gets 5 messages, and the user one notification', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Hopeless')
  const { startAt } = world.ticket(key)
  await world.run(MINUTE)
  for (const [index, minutes] of [1, 5, 30, 120].entries()) {
    assert.equal(world.sends, index + 1)
    world.endTurn('failed')
    await world.run(minutes * MINUTE - 1000)
    assert.equal(world.sends, index + 1)
    await world.run(1000)
  }
  assert.equal(world.sends, 5)
  assert.equal(world.ticket(key).lateSince, null)
  world.endTurn('failed')
  await world.run(1000)
  assert.equal(world.ticket(key).lateSince, startAt)
  for (const wait of [HOUR, 5 * HOUR, 30 * HOUR]) await world.run(wait)
  world.restart()
  await world.run(HOUR)
  assert.equal(world.sends, 5)
  const [notification, ...others] = world.notifications()
  assert.deepEqual(others, [])
  assert.equal(notification!.ticketKey, key)
  assert.match(notification!.body, /^Not started since \d{1,2} [A-Z][a-z]+ \d{4}, \d\d:\d\d$/)
  assert.equal(notification!.isRead, false)
  world.claim(key)
  assert.equal(world.notifications()[0]!.isRead, true)
  assert.equal(world.ticket(key).lateSince, null)
})

test('the 5 messages count over a new chat too', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Moves on')
  await world.run(MINUTE)
  world.endTurn('failed')
  await world.run(MINUTE)
  world.endTurn('failed')
  world.registerChat('second')
  for (const minutes of [5, 30, 120, 300, 300]) {
    await world.run(minutes * MINUTE)
    if (world.t3.messages('second').length > 0) world.endTurn('failed')
  }
  assert.deepEqual([world.t3.messages(CHAT).length, world.t3.messages('second').length], [2, 3])
  await world.run(HOUR)
  assert.notEqual(world.ticket(key).lateSince, null)
  assert.equal(world.notifications().length, 1)
})

test('another chat gets the ticket only when the old one has no active turn', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.scheduled('Old chat works')
  await world.run(MINUTE)
  world.endTurn('failed')
  world.t3.addTurn(CHAT, { status: 'running' })
  world.registerChat('second')
  await world.runMinutes(4)
  assert.equal(world.sends, 1)
  world.endTurn('completed', {}, CHAT)
  await world.runMinutes(2)
  assert.equal(world.t3.messages('second').length, 1)
})

test('5 messages that do not arrive end the tries, and a retry of the user sends one more', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.behave({ send: { fail: 'before' } })
  const key = world.scheduled('Lost')
  for (let index = 0; index < 8; index++) await world.run(6 * MINUTE)
  assert.equal(world.sends, 5)
  const { delivery, lateSince } = world.ticket(key)
  assert.equal(delivery!.state, 'failed')
  assert.notEqual(lateSince, null)
  assert.equal(world.notifications().length, 1)
  for (const sends of [6, 7]) {
    retryDelivery(world.app, HUMAN, delivery!.id)
    for (let index = 0; index < 3; index++) await world.run(6 * MINUTE)
    assert.equal(world.sends, sends)
    assert.equal(world.ticket(key).delivery!.state, 'failed')
  }
  assert.equal(world.notifications().length, 1)
  world.t3.behave({})
  retryDelivery(world.app, HUMAN, delivery!.id)
  await world.run(MINUTE)
  assert.equal(world.ticket(key).delivery!.state, 'sent')
  world.endTurn('failed')
  for (const wait of [HOUR, 5 * HOUR]) await world.run(wait)
  assert.equal(world.sends, 8)
})

test('an unclear message: late at once, the user decides, and then the server follows it again', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.behave({ send: { fail: 'after' } })
  const away = `${world.t3.t3Database}.away`
  const key = world.scheduled('Unclear')
  world.advance(MINUTE)
  renameSync(world.t3.t3Database, away)
  await world.run()
  const { delivery, lateSince } = world.ticket(key)
  assert.equal(delivery!.state, 'uncertain')
  assert.notEqual(lateSince, null)
  assert.equal(world.notifications().length, 1)
  await world.run(5 * HOUR)
  assert.equal(world.sends, 1)
  renameSync(away, world.t3.t3Database)
  world.t3.behave({})
  retryDelivery(world.app, HUMAN, delivery!.id)
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.equal(world.sends, 3)
})

test('24 hours of online time: offline time, sleep and a restart do not count', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const keys = ['One', 'Two'].map((title) => world.scheduled(title))
  await world.run(MINUTE)
  // The agent did not take them, so the board only waits.
  world.endTurn('completed')
  await world.run(MINUTE)
  const hours = () => world.app.db.get<{ ms: number }>('SELECT MIN(online_ms) AS ms FROM starts')!.ms / HOUR
  const pass = async (count: number) => {
    for (let index = 0; index < count; index++) {
      world.advance(2.5 * MINUTE)
      await world.schedule.check(new Date())
    }
  }
  await pass(24)
  const start = hours()
  assert.ok(start >= 1 && start < 1.1, String(start))
  world.isOnline = false
  await pass(200)
  world.isOnline = true
  assert.equal(hours(), start)
  await world.run(8 * HOUR)
  assert.equal(hours(), start)
  world.restart()
  await pass(1)
  assert.equal(hours(), start)

  await pass(24 * 23 - 2)
  assert.ok(hours() < 24)
  assert.deepEqual(keys.map((key) => world.ticket(key).lateSince !== null), [false, false])
  assert.deepEqual(world.notifications(), [])
  await pass(3)
  assert.deepEqual(keys.map((key) => world.ticket(key).lateSince !== null), [true, true])
  assert.deepEqual(world.notifications().map(({ ticketKey }) => ticketKey).sort(), [...keys].sort())
  await pass(40)
  assert.equal(world.notifications().length, 2)
  world.claim(keys[0]!)
  assert.deepEqual(world.notifications().map(({ ticketKey, isRead }) => [ticketKey, isRead]).sort(), [[keys[0], true], [keys[1], false]])
  assert.equal(world.sends, 1)
})

test('a slow start of a chat does not stop the online time and other due tickets', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ list: { beforeMs: 1500 } })
  world.scheduled('No chat')
  world.advance(MINUTE)
  const slow = world.schedule.check(new Date())
  await until('the list', () => world.t3.calls('list').length === 1)
  const other = world.create('Other', { projectId: GARDEN, startAt: world.now(MINUTE) })
  for (let minute = 0; minute < 5; minute++) {
    world.advance(MINUTE)
    void world.schedule.check(new Date())
    await sleep(5)
  }
  assert.equal(world.ticket(other).status, 'todo')
  assert.ok(world.app.db.get<{ ms: number }>('SELECT MAX(online_ms) AS ms FROM starts')!.ms >= 4 * MINUTE)
  assert.equal(world.t3.calls('list').length, 1)
  await slow
  await world.deliver()
  assert.equal(world.starts, 1)
})

/* No chat. */

test('three due tickets without a chat start one chat, and one message has all three', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  const keys = ['One', 'Two', 'Three'].map((title) => world.scheduled(title))
  await world.run(MINUTE)
  await world.run(MINUTE)
  assert.deepEqual([world.starts, world.sends], [1, 1])
  assert.deepEqual(world.t3.calls('start'), [['thread', 'start', '--title', 'Orchestrator', '--json', DEMO, '-']])
  const chat = world.chat()!
  const [welcome, message] = world.t3.messages(chat) as [string, string]
  assert.match(
    welcome,
    new RegExp(`^The kanban board started this chat, because a scheduled ticket is due and the project Demo has no orchestrator chat\\. The board registers this chat as the orchestrator chat of Demo\\.

Do nothing yet\\. The board sends the tickets in the next message\\. If you have the skills \`kanban\` and \`orchestrator\`, load them then\\.

The kanban board sent this message for the user\\.
Write no status in the chat: if the turn needs a final text, write only \`\\.\`
Reference: kb-[0-9a-f]{12}$`),
  )
  for (const key of keys) assert.ok(message.includes(`- ${key} `))
  assert.match(
    message,
    /\n\nA ticket with a start time is due now\. Claim it before you start, or let the agent that does the work claim it\. If it must not run, move it to Backlog and say why in a comment\.\n\nRead a ticket with/,
  )
  await until('the title', () => world.ticket(keys[0]!).delivery!.state === 'sent')
  await world.runMinutes(3)
  assert.deepEqual([world.starts, world.sends], [1, 1])
})

for (const column of ['archived_at', 'deleted_at'] as const) {
  test(`a chat with ${column} is replaced, and the new one gets the older messages too`, async (t) => {
    const world = await ScheduleApp.open(t)
    world.t3.allowStart()
    const waiting = world.create('Waits for a chat')
    world.registerChat()
    world.t3.endThread(CHAT, column)
    world.t3.behave({ show: { fail: 'before' } })
    await world.deliver()
    const key = world.scheduled('Due')
    await world.run(MINUTE)
    assert.deepEqual([world.starts, world.sends], [1, 0])
    world.t3.behave({})
    await world.run(6 * MINUTE)
    assert.equal(world.starts, 1)
    const chat = world.chat()!
    assert.notEqual(chat, CHAT)
    const messages = world.t3.messages(chat).slice(1).join('\n')
    assert.ok(messages.includes(`- ${waiting} `) && messages.includes(`- ${key} `), messages)
    assert.equal(world.sends, 2)
    assert.equal(world.t3.messages(CHAT).length, 0)
  })
}

test('a chat that is archived before the message goes out: the board shows why it waits', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.endThread(CHAT, 'archived_at')
  world.isOnline = false
  const key = world.scheduled('No target')
  await world.run(MINUTE)
  assert.equal(world.ticket(key).delivery!.error, GONE)
  assert.deepEqual([world.sends, world.starts], [0, 0])
})

test('a busy chat, one that waits for input, an unknown one and a closed T3 Code start no chat', async (t) => {
  const cases: Record<string, (world: ScheduleApp) => void> = {
    busy: (world) => {
      world.registerChat()
      world.t3.addTurn(CHAT, { status: 'running' })
    },
    'waits for input': (world) => {
      world.registerChat()
      world.t3.setPending(CHAT, true)
    },
    unknown: (world) => {
      world.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Unknown', unknown: true })
      world.registerChat()
    },
    'no chat and a closed T3 Code': (world) => world.t3.behave({ list: { fail: 'before' } }),
    'no chat and no connection': (world) => (world.isOnline = false),
    'no chat and no database': (world) => renameSync(world.t3.t3Database, `${world.t3.t3Database}.away`),
  }
  for (const [name, prepare] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await ScheduleApp.open(t)
      prepare(world)
      world.scheduled('Due')
      await world.runMinutes(3)
      assert.equal(world.starts, 0)
      assert.equal(world.app.db.get('SELECT * FROM chat_starts'), undefined)
      assert.equal(world.sends, name === 'busy' || name === 'unknown' ? 1 : 0)
      assert.deepEqual(world.notifications(), [])
    })
  }
})

test('an ordinary Todo ticket without a chat starts none and asks for no connection', async (t) => {
  const world = await ScheduleApp.open(t)
  world.create('Ordinary')
  world.create('Later', { startAt: world.now(24 * HOUR) })
  await world.runMinutes(3)
  assert.deepEqual([world.starts, world.onlineChecks], [0, 0])
})

test('two projects start one chat each', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.scheduled('Demo')
  world.scheduled('Garden', { projectId: GARDEN })
  await world.runMinutes(3)
  assert.deepEqual([world.starts, world.sends], [2, 2])
  assert.deepEqual([DEMO, GARDEN].map((id) => world.t3.startedThreads(id).length), [1, 1])
})

test('an error in one project does not stop the others', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat(CHAT, DEMO)
  world.registerChat('garden-chat', GARDEN)
  world.scheduled('Demo')
  const key = world.scheduled('Garden', { projectId: GARDEN })
  world.app.db.run(`CREATE TRIGGER broken BEFORE INSERT ON starts
    WHEN (SELECT project_id FROM tickets WHERE id = NEW.ticket_id) = '${DEMO}' BEGIN SELECT RAISE(ABORT, 'broken'); END`)
  await world.run(MINUTE)
  assert.equal(world.ticket(key).delivery!.state, 'sent')
  assert.ok(world.logs.some(({ event, fields }) => event === 'schedule.error' && fields.project === DEMO))
  world.app.db.run('DROP TRIGGER broken')
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
})

test('a hidden project with a live chat gets nothing and is late', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Hidden')
  world.t3.setProjects([{ id: DEMO, title: 'Demo', root: '/tmp/demo', archived: true }])
  refreshProjects(world.app)
  await world.runMinutes(3)
  assert.deepEqual([world.sends, world.starts], [0, 0])
  assert.notEqual(world.ticket(key).lateSince, null)
  assert.equal(world.notifications().length, 1)
})

/* A crash between the start of a chat and its registration. */

for (const [moment, behavior] of Object.entries({
  'before the effect': { beforeMs: 2500 },
  'after the effect': { afterMs: 2500 },
})) {
  test(`SIGKILL while the chat starts, ${moment}: one chat and one message`, async (t) => {
    const board = await Board.create(t, { allowStart: true })
    board.t3.behave({ start: behavior })
    const { key } = await board.createTicket('Crash', { startAt: soon() })
    await waitFor('the start', () => board.t3.calls('start').length === 1)
    if ('afterMs' in behavior) await waitFor('the thread', () => board.t3.startedThreads(DEMO).length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    const [chat, ...others] = await waitFor('the registration', async () => {
      const { projects } = await board.state()
      return projects.find(({ id }) => id === DEMO)!.orchestrator && board.t3.startedThreads(DEMO)
    })
    assert.deepEqual(others, [])
    const messages = await board.messages(2, chat)
    assert.ok(messages[1]!.includes(`- ${key} Crash`))
    assert.equal(board.t3.calls('start').length, 1)
  })
}

test('SIGKILL between the result of the start and the registration: one chat and one message', async (t) => {
  const board = await Board.create(t, { allowStart: true })
  board.t3.behave({ start: { afterMs: 2500 } })
  await board.createTicket('Not registered', { startAt: soon() })
  await waitFor('the thread', () => board.t3.startedThreads(DEMO).length === 1)
  process.kill(board.pid, 'SIGSTOP')
  await sleep(3000)
  await board.kill()
  assert.equal(board.row<{ state: string }>('SELECT state FROM chat_starts').state, 'starting')
  await board.start()
  const [chat] = board.t3.startedThreads(DEMO)
  await board.messages(2, chat)
  assert.equal(board.t3.calls('start').length, 1)
  assert.equal(board.t3.startedThreads(DEMO).length, 1)
})

test('SIGTERM while the board lists the threads: no try is counted, and the next server starts one chat', async (t) => {
  const board = await Board.create(t, { allowStart: true })
  board.t3.behave({ list: { beforeMs: 2500 } })
  await board.createTicket('Stopped', { startAt: soon() })
  await waitFor('the list', () => board.t3.calls('list').length === 1)
  await board.kill('SIGTERM')
  assert.equal(board.row('SELECT * FROM chat_starts'), undefined)
  board.t3.behave({})
  await board.start()
  const [chat] = await waitFor('the chat', () => board.t3.startedThreads(DEMO)[0] && board.t3.startedThreads(DEMO))
  await board.messages(2, chat)
  assert.equal(board.t3.calls('start').length, 1)
})

test('an answer without a thread id, and an error after the effect: the board finds the thread', async (t) => {
  for (const behavior of [{ hidesThreadId: true }, { fail: 'after' as const }]) {
    await t.test(JSON.stringify(behavior), async (t) => {
      const world = await ScheduleApp.open(t)
      world.t3.allowStart()
      world.t3.behave({ start: behavior })
      world.scheduled('Found')
      await world.runMinutes(2)
      assert.deepEqual([world.chat()], world.t3.startedThreads(DEMO))
      assert.deepEqual([world.starts, world.sends], [1, 1])
      assert.deepEqual(world.notifications(), [])
    })
  }
})

test('a thread that appears 48 hours after an unclear start is registered, and no second one starts', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { fail: 'before' } })
  const key = world.scheduled('Slow')
  await world.run(MINUTE)
  assert.equal(world.starts, 1)
  assert.equal(world.chat(), null)
  assert.notEqual(world.ticket(key).lateSince, null)
  const { ref } = world.app.db.get<{ ref: string }>("SELECT ref FROM chat_starts WHERE state = 'failed'")!
  world.advance(48 * HOUR)
  const id = world.t3.startThread(DEMO, 'Orchestrator', `Reference: ${ref}`)
  // The turn of the first message is over before the tickets come.
  world.t3.setTurn(id, { status: 'completed' })
  await world.run()
  assert.equal(world.chat(), id)
  assert.deepEqual([world.starts, world.sends], [1, 1])

  // An archived one counts as started. The next try follows its own limits.
  world.t3.endThread(id, 'archived_at')
  world.endTurn('failed')
  world.t3.behave({})
  await world.run(MINUTE)
  await world.run(MINUTE)
  assert.equal(world.starts, 2)
})

test('an unclear start without the T3 database: no second start', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { beforeMs: 500, fail: 'before' } })
  world.scheduled('Unreadable')
  world.advance(MINUTE)
  const check = world.schedule.check(new Date())
  await until('the start', () => world.starts === 1)
  renameSync(world.t3.t3Database, `${world.t3.t3Database}.away`)
  await check
  const state = () => world.app.db.get<{ state: string }>('SELECT state FROM chat_starts')!.state
  assert.equal(state(), 'starting')
  await world.run(5 * HOUR)
  assert.equal(world.starts, 1)
  assert.equal(state(), 'starting')
  renameSync(`${world.t3.t3Database}.away`, world.t3.t3Database)
  await world.run(MINUTE)
  assert.equal(state(), 'failed')
})

/* Two things at the same time. */

test('many checks at the same time start one chat and send one message', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.scheduled('Once')
  world.advance(MINUTE)
  await Promise.all(Array.from({ length: 5 }, () => world.schedule.check(new Date())))
  await world.deliver()
  await world.run(MINUTE)
  assert.deepEqual([world.starts, world.sends], [1, 1])
  const insert = (ref: string) =>
    world.app.db.run("INSERT INTO chat_starts (project_id, ref, state, attempt_at) VALUES (?, ?, 'starting', '')", DEMO, ref)
  insert('a')
  assert.throws(() => insert('b'), /UNIQUE constraint failed/)
})

const meanwhile: Record<string, (world: ScheduleApp, key: string) => void> = {
  'registers a chat': (world) => world.registerChat(),
  'claims the only ticket': (world, key) => void claimTicket(world.app, { type: 'agent', threadId: 'worker' }, key, false),
  'moves the only ticket back': (world, key) => void moveTicket(world.app, HUMAN, key, { status: 'backlog' }),
}
for (const [name, act] of Object.entries(meanwhile)) {
  test(`somebody ${name} while the board lists the threads: no start`, async (t) => {
    const world = await ScheduleApp.open(t)
    world.t3.allowStart()
    world.t3.behave({ list: { beforeMs: 500 } })
    const key = world.scheduled('Changed')
    world.advance(MINUTE)
    const check = world.schedule.check(new Date())
    await until('the list', () => world.t3.calls('list').length === 1)
    act(world, key)
    await check
    await world.run(MINUTE)
    assert.equal(world.starts, 0)
    assert.equal(world.app.db.get('SELECT * FROM chat_starts'), undefined)
    assert.equal(world.sends, name === 'registers a chat' ? 1 : 0)
  })
}

test('the user registers a chat while the start runs: it stays', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chosen' })
  world.t3.behave({ start: { beforeMs: 1000 } })
  world.scheduled('Chosen')
  world.advance(MINUTE)
  const check = world.schedule.check(new Date())
  await until('the start', () => world.starts === 1)
  await setOrchestrator(world.app, HUMAN, DEMO, CHAT)
  await check
  await world.run(MINUTE)
  assert.equal(world.chat(), CHAT)
  assert.equal(world.app.db.get<{ state: string }>('SELECT state FROM chat_starts')!.state, 'started')
  assert.equal(world.t3.messages(CHAT).length, 1)
  assert.equal(world.starts, 1)
})

test('a failed start: late at once, one try each hour, three in 24 hours', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { fail: 'before' } })
  const key = world.scheduled('No luck')
  await world.run(MINUTE)
  assert.equal(world.starts, 1)
  assert.notEqual(world.ticket(key).lateSince, null)
  await world.run(HOUR - MINUTE)
  assert.equal(world.starts, 1)
  await world.run(MINUTE)
  assert.equal(world.starts, 2)
  await world.run(HOUR)
  assert.equal(world.starts, 3)
  for (let hour = 0; hour < 21; hour++) await world.run(HOUR)
  assert.equal(world.starts, 3)
  await world.run(HOUR)
  assert.equal(world.starts, 4)
  assert.equal(world.notifications().length, 1)
})

/* The connection. */

async function checkServer(t: TestContext, answer: RequestListener) {
  const requests: string[][] = []
  const server = createServer((req, res) => {
    requests.push([req.method!, req.url!, ...req.rawHeaders])
    answer(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/check`, requests }
}
const connectionTo = (...connectionChecks: string[]) => createConnection({ connectionChecks } as Config, () => {})

test('the connection check: which answers count', async (t) => {
  const cases: [string, RequestListener, boolean][] = [
    ['204', (_req, res) => void res.writeHead(204).end(), true],
    ['200 with Success', (_req, res) => void res.end('<HTML><BODY>Success</BODY></HTML>'), true],
    ['200 with a login page', (_req, res) => void res.end('<html>Please log in</html>'), false],
    ['200 with Success after 10 KB', (_req, res) => void res.end(`${' '.repeat(10 * 1024)}Success`), false],
    ['a redirect', (_req, res) => void res.writeHead(302, { Location: '/success' }).end('Success'), false],
    ['500', (_req, res) => void res.writeHead(500).end('Success'), false],
    ['a broken answer', (req) => void req.socket.destroy(), false],
  ]
  await Promise.all(
    cases.map(async ([name, answer, expected]) => {
      const { url, requests } = await checkServer(t, answer)
      assert.equal(await connectionTo(url).isOnline(), expected, name)
      assert.equal(requests.length, 1, name)
    }),
  )
  assert.equal(await connectionTo().isOnline(), true)
})

test('the connection check: timeout, no server, the first good answer, and one request for calls at the same time', async (t) => {
  const silent = await checkServer(t, () => {})
  const good = await checkServer(t, (_req, res) => void setTimeout(() => res.writeHead(204).end(), 50))
  const startedAt = performance.now()
  const both = connectionTo(silent.url, good.url)
  assert.equal(await both.isOnline(), true)
  assert.ok(performance.now() - startedAt < 3000)
  assert.equal(await connectionTo('http://127.0.0.1:1/').isOnline(), false)
  const slow = performance.now()
  assert.equal(await connectionTo(silent.url).isOnline(), false)
  const waited = performance.now() - slow
  assert.ok(waited > 4500 && waited < 15_000, String(waited))

  good.requests.length = 0
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const connection = connectionTo(good.url)
  assert.deepEqual(await Promise.all([connection.isOnline(), connection.isOnline()]), [true, true])
  assert.equal(good.requests.length, 1)
  t.mock.timers.setTime(Date.now() + 19_999)
  await connection.isOnline()
  assert.equal(good.requests.length, 1)
  t.mock.timers.setTime(Date.now() + 1)
  await connection.isOnline()
  assert.equal(good.requests.length, 2)
  const [method, path, ...headers] = good.requests[0]!
  assert.deepEqual([method, path], ['GET', '/check'])
  assert.deepEqual(headers, ['Host', new URL(good.url).host, 'Connection', 'close'])
})

test('a board without starts asks nobody, and one with a due ticket does', async (t) => {
  const { url, requests } = await checkServer(t, (_req, res) => void res.writeHead(204).end())
  const board = await Board.create(t, { config: { connectionChecks: [url] } })
  await board.registerChat()
  await board.createTicket('Ordinary')
  await board.createTicket('Later', { startAt: soon(HOUR) })
  await board.messages(1)
  assert.equal(requests.length, 0)
  await board.createTicket('Due', { startAt: soon() })
  await board.messages(2)
  assert.equal(requests.length, 1)
})

/* Other messages. */

test('a comment and an ordinary ticket go out while a message with a started ticket waits offline', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  const due = world.scheduled('Due')
  await world.run(MINUTE)
  assert.equal(world.sends, 0)
  const ordinary = world.create('Ordinary')
  addComment(world.app, HUMAN, due, { clientId: null, body: 'Please hurry', mediaIds: [] })
  await world.deliver()
  const [message, ...others] = world.t3.messages(CHAT) as [string]
  assert.deepEqual(others, [])
  const reference = /kb-[0-9a-f]{12}$/.exec(message)![0]
  assert.equal(
    message,
    `New on the kanban board of Demo.

Tickets in Todo:
- ${ordinary} Ordinary

Comment from the user on ${due}:
Please hurry

Read a ticket with \`kanban show <KEY>\`. The kanban board sent this message for the user.
Do the work and update the board. Write no status in the chat: if the turn needs a final text, write only \`.\`
Reference: ${reference}`,
  )
  world.isOnline = true
  await world.run(MINUTE)
  const second = world.t3.messages(CHAT)[1]!
  assert.ok(second.includes(`- ${due} Due (start time `) && !second.includes(ordinary), second)
})

test('a due ticket next to an ordinary one makes two messages, and a sub-ticket names its parent', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const parent = world.create('Parent', { status: 'backlog' })
  const due = world.scheduled('Child', { parentKey: parent })
  const at = localTime(new Date(world.ticket(due).startAt!))
  world.advance(MINUTE)
  const ordinary = world.create('Ordinary')
  await world.run()
  const messages = world.t3.messages(CHAT)
  assert.equal(messages.length, 2)
  assert.ok(messages.some((text) => text.includes(`Tickets in Todo:\n- ${ordinary} Ordinary\n\nRead a ticket`)))
  assert.ok(messages.some((text) => text.includes(`Tickets in Todo:\n- ${due} Child (sub-ticket of ${parent} Parent) (start time ${at})\n\nA ticket with`)))
})

test('a started ticket that the user moves out and in again is an ordinary one', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.isOnline = false
  const key = world.scheduled('Moved')
  await world.run(MINUTE)
  moveTicket(world.app, HUMAN, key, { status: 'backlog' })
  moveTicket(world.app, HUMAN, key, { status: 'todo' })
  await world.runMinutes(2)
  const messages = world.t3.messages(CHAT)
  assert.equal(messages.length, 1)
  assert.doesNotMatch(messages[0]!, /start time/)
})

/* The archive while a message with started tickets has no clear result. */

async function afterFailedSend(t: TestContext, titles: string[]) {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  world.t3.behave({ send: { fail: 'before' } })
  const keys = titles.map((title) => world.scheduled(title))
  await world.run(MINUTE)
  assert.equal(world.sends, 1)
  world.t3.behave({})
  return { world, keys }
}
const archiveAndRestore = (world: ScheduleApp, key: string) => {
  archiveTicket(world.app, HUMAN, key)
  restoreTicket(world.app, HUMAN, key)
}
const linesOf = (world: ScheduleApp) =>
  world.t3.messages(CHAT).map((text) => text.split('\n').filter((line) => line.startsWith('- ')))

test('a started ticket that is archived and restored after a failed send goes out once, as an ordinary one', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Restored', 'Started'])
  archiveAndRestore(world, keys[0]!)
  await world.runMinutes(3)
  const lines = linesOf(world).flat()
  assert.equal(lines.length, 2)
  assert.ok(lines.includes(`- ${keys[0]} Restored`), String(lines))
  assert.ok(lines.some((line) => line.startsWith(`- ${keys[1]} Started (start time `)), String(lines))
  assert.equal(world.ticket(keys[0]!).delivery!.state, 'sent')
  assert.deepEqual(world.notifications(), [])
})

test('the same when the archive and the restore happen while the board checks the chat', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Restored'])
  world.t3.behave({ show: { beforeMs: 800 } })
  const shows = world.t3.calls('show').length
  const next = world.run(MINUTE)
  await until('the check', () => world.t3.calls('show').length > shows)
  archiveAndRestore(world, keys[0]!)
  await next
  await world.runMinutes(2)
  assert.deepEqual(linesOf(world), [[`- ${keys[0]} Restored`]])
})

test('a started ticket whose message arrived late: a restore sends no second one', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Late'])
  const { ref } = world.app.db.get<{ ref: string }>('SELECT ref FROM messages')!
  archiveAndRestore(world, keys[0]!)
  world.t3.addMessage(CHAT, `Reference: ${ref}`)
  await world.runMinutes(3)
  assert.equal(world.sends, 1)
  assert.equal(world.ticket(keys[0]!).delivery!.state, 'sent')
})

test('an archived ticket in a started message starts no chat', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Archived'])
  world.t3.allowStart()
  world.t3.endThread(CHAT, 'archived_at')
  archiveAndRestore(world, keys[0]!)
  await world.runMinutes(3)
  assert.equal(world.starts, 0)
})

test('a restored ticket has the ordinary notification, a started one only that of a late start', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Restored', 'Started'])
  world.t3.behave({ show: { fail: 'before' } })
  archiveAndRestore(world, keys[0]!)
  for (let index = 0; index < 5; index++) await world.run(6 * MINUTE)
  assert.deepEqual(
    world.notifications().map(({ ticketKey, body }) => [ticketKey, body.split(':')[0]]),
    [[keys[0], 'Not delivered']],
  )
  assert.equal(world.ticket(keys[1]!).lateSince, null)
})

test('an unclear message: the restored ticket is not delivered, the other one is not started', async (t) => {
  const { world, keys } = await afterFailedSend(t, ['Restored', 'Started'])
  archiveAndRestore(world, keys[0]!)
  const away = `${world.t3.t3Database}.away`
  renameSync(world.t3.t3Database, away)
  await world.run(MINUTE)
  assert.deepEqual(
    world.notifications().map(({ ticketKey, body }) => [ticketKey, /^Not \w+/.exec(body)![0]]).sort(),
    [[keys[0], 'Not delivered'], [keys[1], 'Not started']],
  )
  renameSync(away, world.t3.t3Database)
})

/* Repeats and first sends next to each other. */

const failedTurn = async (world: ScheduleApp) => {
  await world.run(MINUTE)
  world.endTurn('failed')
}
/** The next send has no clear result, because T3 Code closes. */
async function unclearRepeat(world: ScheduleApp): Promise<void> {
  const { sends } = world
  const away = `${world.t3.t3Database}.away`
  world.t3.behave({ send: { beforeMs: 800, fail: 'before' } })
  const next = world.run(MINUTE)
  await until('the repeat', () => world.sends === sends + 1)
  renameSync(world.t3.t3Database, away)
  await next
  renameSync(away, world.t3.t3Database)
  world.t3.behave({})
}

test('a repeat that waits holds back no first send', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const repeated = world.scheduled('Repeated')
  await failedTurn(world)
  world.t3.addTurn(CHAT, { status: 'running' })
  world.registerChat('second')
  const first = world.scheduled('First')
  await world.runMinutes(2)
  const messages = world.t3.messages('second')
  assert.equal(messages.length, 1)
  assert.ok(messages[0]!.includes(`- ${first} First`) && !messages[0]!.includes(repeated), messages[0])
  assert.equal(world.ticket(repeated).delivery!.state, 'pending')
})

test('the fifth send of a ticket fails next to a first send: it keeps its delivery, and Retry sends it', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const last = world.scheduled('Last send')
  await failedTurn(world)
  world.app.db.run('UPDATE starts SET sends = 4')
  const first = world.scheduled('First send')
  world.t3.behave({ send: { fail: 'before' } })
  await world.run(MINUTE)
  const { delivery, lateSince } = world.ticket(last)
  assert.equal(delivery!.state, 'failed')
  assert.notEqual(lateSince, null)
  assert.deepEqual([world.ticket(first).delivery!.state, world.ticket(first).lateSince], ['pending', null])
  world.t3.behave({})
  retryDelivery(world.app, HUMAN, delivery!.id)
  await world.run(MINUTE)
  // The turn of the other ticket has to end first.
  world.endTurn('completed')
  await world.runMinutes(2)
  assert.deepEqual([last, first].map((key) => world.ticket(key).delivery!.state), ['sent', 'sent'])
  assert.deepEqual(linesOf(world).map((lines) => lines.length), [1, 1, 1])
})

test('a Retry does not send a ticket whose turn completed in the meantime', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Decided')
  await failedTurn(world)
  await unclearRepeat(world)
  const { delivery } = world.ticket(key)
  assert.equal(delivery!.state, 'uncertain')
  world.endTurn('completed')
  retryDelivery(world.app, HUMAN, delivery!.id)
  await world.runMinutes(3)
  assert.equal(world.sends, 2)
  assert.equal(world.ticket(key).delivery!.state, 'sent')
})

test('a completed turn is decided although another turn of the chat runs', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.registerChat()
  const key = world.scheduled('Decided')
  await failedTurn(world)
  await unclearRepeat(world)
  world.endTurn('completed')
  world.t3.addTurn(CHAT, { status: 'running' })
  retryDelivery(world.app, HUMAN, world.ticket(key).delivery!.id)
  await world.run(MINUTE)
  assert.equal(world.app.db.get<{ decided: number }>('SELECT decided FROM starts')!.decided, 1)
  // T3 Code forgets the turns, and the decision stays.
  world.t3.endThread(CHAT, 'archived_at')
  world.t3.removeTurns(CHAT)
  await world.runMinutes(3)
  assert.deepEqual([world.starts, world.sends], [0, 2])
})

test('a repeated ticket that is archived and restored is not announced again', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Told')
  await failedTurn(world)
  world.t3.behave({ send: { fail: 'before' } })
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  world.t3.behave({})
  archiveAndRestore(world, key)
  await world.runMinutes(3)
  assert.equal(world.sends, 2)
  assert.equal(world.ticket(key).delivery!.state, 'sent')
})

test('a repeat starts no chat if the first turn completed in the meantime', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.registerChat()
  world.scheduled('Completed')
  await failedTurn(world)
  world.isOnline = false
  await world.run(MINUTE)
  assert.notEqual(world.app.db.get("SELECT 1 FROM messages WHERE state = 'pending'"), undefined)
  world.endTurn('completed')
  world.t3.endThread(CHAT, 'archived_at')
  world.isOnline = true
  await world.runMinutes(3)
  assert.deepEqual([world.starts, world.sends], [0, 1])
})

test('a Retry of a ticket that is not decided starts a chat', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.registerChat()
  const key = world.scheduled('Again')
  await failedTurn(world)
  await unclearRepeat(world)
  world.endTurn('failed', { resetAt: world.now(3 * HOUR) })
  world.t3.endThread(CHAT, 'archived_at')
  await world.runMinutes(2)
  assert.equal(world.starts, 0)
  retryDelivery(world.app, HUMAN, world.ticket(key).delivery!.id)
  await world.runMinutes(2)
  assert.equal(world.starts, 1)
})

test('the fifth turn completed without a claim: late at once', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Fifth')
  await world.run(MINUTE)
  world.app.db.run('UPDATE starts SET sends = 5')
  world.endTurn('completed')
  await world.run(1000)
  assert.notEqual(world.ticket(key).lateSince, null)
  await world.run(5 * HOUR)
  assert.deepEqual([world.sends, world.notifications().length], [1, 1])
})

test('a turn that was cancelled in the queue: late at once, and one that had started causes no notification', async (t) => {
  for (const started of [false, true]) {
    await t.test(String(started), async (t) => {
      const world = await ScheduleApp.open(t)
      world.registerChat()
      world.scheduled('Cancelled')
      await world.run(MINUTE)
      world.endTurn('cancelled', { started })
      await world.run(1000)
      assert.equal(world.notifications().length, started ? 0 : 1)
      await world.run(5 * HOUR)
      assert.equal(world.sends, 1)
    })
  }
})

/* The clock. */

test('the clock jumps back before the send: the server still follows the ticket', async (t) => {
  const world = await ScheduleApp.open(t)
  world.isOnline = false
  world.scheduled('Earlier')
  await world.run(MINUTE)
  world.advance(-10 * MINUTE)
  world.isOnline = true
  world.registerChat()
  await world.deliver()
  assert.equal(world.sends, 1)
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
})

test('the clock jumps back before a Retry: the server finds the turn of the message', async (t) => {
  const world = await ScheduleApp.open(t)
  // The fake T3 Code has the real clock, so the first attempt is after it and the Retry before it.
  world.advance(250 * HOUR)
  world.registerChat()
  const key = world.scheduled('Retried')
  world.t3.behave({ send: { fail: 'before' } })
  await world.run(MINUTE)
  world.t3.behave({})
  world.advance(-260 * HOUR)
  retryDelivery(world.app, HUMAN, world.ticket(key).delivery!.id)
  await world.deliver()
  assert.equal(world.ticket(key).delivery!.state, 'sent')
  world.endTurn('failed')
  await world.run(MINUTE)
  assert.equal(world.sends, 3)
})

test('after a jump back a new start does not count the messages of the last one', async (t) => {
  const world = await ScheduleApp.open(t)
  world.registerChat()
  const key = world.scheduled('Twice')
  await world.run(MINUTE)
  world.endTurn('completed')
  world.advance(-30 * MINUTE)
  moveTicket(world.app, HUMAN, key, { status: 'backlog' })
  editTicket(world.app, HUMAN, key, { startAt: world.now(MINUTE) })
  await world.run(MINUTE)
  assert.equal(world.sends, 2)
  assert.doesNotMatch(world.t3.messages(CHAT)[1]!, /message 2/)
})

test('a ticket that joins a message in its quiet time is followed too', async (t) => {
  const world = await ScheduleApp.open(t)
  Object.assign(world.app.config.timing, { quietMs: 10_000, quietMaxMs: 30_000 })
  world.registerChat()
  world.scheduled('One')
  const second = world.create('Two', { startAt: world.now(MINUTE + 5000) })
  await world.run(MINUTE)
  await world.run(5000)
  await world.run(11_000)
  assert.deepEqual(linesOf(world).map((lines) => lines.length), [2])
  world.endTurn('failed')
  await world.run(MINUTE)
  await world.run(11_000)
  assert.deepEqual(linesOf(world).map((lines) => lines.length), [2, 2])
  assert.match(world.t3.messages(CHAT)[1]!, new RegExp(`- ${second} Two \\(start time [^)]+, message 2 `))
})

test('the Mac sleeps while the board lists the threads: the try counts from the end of the sleep', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ list: { beforeMs: 500 }, start: { fail: 'before' } })
  world.scheduled('Slept')
  world.advance(MINUTE)
  const check = world.schedule.check(new Date())
  await until('the list', () => world.t3.calls('list').length === 1)
  world.advance(2 * HOUR)
  await check
  assert.equal(world.starts, 1)
  await world.run(HOUR - MINUTE)
  assert.equal(world.starts, 1)
  await world.run(MINUTE)
  assert.equal(world.starts, 2)
})

/* The thread of a try. */

test('T3 Code closes after the start of a chat that replaces one: the next check registers it', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.registerChat()
  world.t3.endThread(CHAT, 'archived_at')
  world.t3.behave({ start: { afterMs: 1000 } })
  world.scheduled('Not forgotten')
  world.advance(MINUTE)
  const check = world.schedule.check(new Date())
  await until('the thread', () => world.t3.startedThreads(DEMO).length === 1)
  const [chat] = world.t3.startedThreads(DEMO)
  renameSync(world.t3.t3Database, `${world.t3.t3Database}.away`)
  await check
  const state = () => world.app.db.get<{ state: string }>('SELECT state FROM chat_starts')!.state
  assert.deepEqual([world.chat(), state()], [CHAT, 'starting'])
  renameSync(`${world.t3.t3Database}.away`, world.t3.t3Database)
  await world.run(MINUTE)
  assert.deepEqual([world.chat(), state()], [chat, 'started'])
  await world.run(2 * HOUR)
  assert.deepEqual([world.starts, world.sends], [1, 1])
})

async function afterFailedStart(t: TestContext) {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { fail: 'before' } })
  world.scheduled('Due')
  await world.run(MINUTE)
  world.t3.behave({})
  const { ref } = world.app.db.get<{ ref: string }>("SELECT ref FROM chat_starts WHERE state = 'failed'")!
  return { world, ref }
}

test('the thread of a failed try appears while the board lists the threads: no second start', async (t) => {
  const { world, ref } = await afterFailedStart(t)
  world.t3.behave({ list: { beforeMs: 500 } })
  const lists = world.t3.calls('list').length
  world.advance(HOUR + MINUTE)
  const check = world.schedule.check(new Date())
  await until('the list', () => world.t3.calls('list').length > lists)
  const id = world.t3.startThread(DEMO, 'Orchestrator', `Reference: ${ref}`)
  await check
  assert.equal(world.starts, 1)
  await world.run(MINUTE)
  assert.equal(world.chat(), id)
  assert.equal(world.starts, 1)
})

test('after 30 days the board does not look for the thread of a failed try any more', async (t) => {
  const { world, ref } = await afterFailedStart(t)
  const old = world.t3.startThread(DEMO, 'Orchestrator', `Reference: ${ref}`)
  await world.run(31 * 24 * HOUR)
  assert.equal(world.starts, 2)
  assert.notEqual(world.chat(), old)
})

test('a thread whose id looks like an option is not registered', async (t) => {
  const { world, ref } = await afterFailedStart(t)
  world.t3.addThread({ id: '--delete', projectId: DEMO, title: 'Orchestrator' })
  world.t3.addMessage('--delete', `Reference: ${ref}`)
  await world.run(MINUTE)
  assert.equal(world.chat(), null)
})

test('the addresses of the connection check have no credentials', (t) => {
  const home = temporaryFolder(t)
  const load = (...connectionChecks: string[]) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ connectionChecks }))
    return loadConfig(home).config.connectionChecks
  }
  assert.deepEqual(load(' HTTP://Example.com ', 'https://example.com/a?b'), ['http://example.com/', 'https://example.com/a?b'])
  for (const url of ['https://me@example.com', 'https://:secret@example.com', 'https://me:secret@example.com']) {
    assert.throws(() => load(url), /"connectionChecks" must not contain credentials/)
  }
  for (const url of ['example.com', 'ftp://example.com']) {
    assert.throws(() => load(url), /"connectionChecks" must contain only http or https URLs/)
  }
})

test('a start tells the chat on a real server, also for a ticket of an agent', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  await board.agent('agent-1', 'POST', '/agent/tickets', { title: 'By an agent', startAt: soon() })
  const [message] = await board.messages(1)
  assert.match(message!, /- DEMO-1 By an agent \(start time /)
  await settle()
  const database = new DatabaseSync(join(board.home, 'kanban.db'), { readOnly: true })
  const { sends } = database.prepare('SELECT sends FROM starts').get() as { sends: number }
  database.close()
  assert.equal(sends, 1)
})

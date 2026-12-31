import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { test } from 'node:test'
import { CHAT, DEMO } from './harness.ts'
import { HOUR, MINUTE, ScheduleApp, until } from './schedule-app.ts'

/** A due ticket and a settled chat. Only the user decides what comes after a chat that the user settled. */

const stateOfTry = (world: ScheduleApp) => world.app.db.get<{ state: string }>('SELECT state FROM chat_starts')!.state

test('a due ticket with a settled chat starts no chat, also after hours, and goes out once after the reopen', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.registerChat()
  world.t3.settle(CHAT)
  const key = world.scheduled('Due')
  await world.runMinutes(3)
  for (let hour = 0; hour < 5; hour++) await world.run(HOUR)
  assert.deepEqual([world.starts, world.sends], [0, 0])
  const { state, reason, error } = world.ticket(key).delivery!
  assert.deepEqual([state, reason, error], ['pending', 'no_orchestrator', 'The orchestrator chat is settled in T3 Code.'])
  assert.deepEqual(world.notifications(), [])

  world.t3.settle(CHAT, false)
  await world.runMinutes(2)
  assert.deepEqual([world.starts, world.sends, world.t3.messages(CHAT).length], [0, 1, 1])
})

test('the thread of a failed try that appears later does not replace a settled chat', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { fail: 'before' } })
  world.scheduled('Slow')
  await world.run(MINUTE)
  assert.deepEqual([world.starts, stateOfTry(world)], [1, 'failed'])
  const { ref } = world.app.db.get<{ ref: string }>('SELECT ref FROM chat_starts')!
  world.registerChat()
  world.t3.settle(CHAT)
  world.t3.startThread(DEMO, 'Orchestrator', `Reference: ${ref}`)
  await world.runMinutes(3)
  await world.run(2 * HOUR)
  assert.deepEqual([world.chat(), world.starts, world.sends], [CHAT, 1, 0])
})

test('an open try ends as started when the user registered a chat and settled it', async (t) => {
  const world = await ScheduleApp.open(t)
  world.t3.allowStart()
  world.t3.behave({ start: { afterMs: 1000 } })
  world.scheduled('Not forgotten')
  world.advance(MINUTE)
  const check = world.schedule.check(new Date())
  await until('the thread', () => world.t3.startedThreads(DEMO).length === 1)
  // The question in the chat keeps the message on the board.
  world.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  world.t3.setPending(CHAT, true)
  renameSync(world.t3.t3Database, `${world.t3.t3Database}.away`)
  world.registerChat()
  await check
  assert.deepEqual([world.chat(), stateOfTry(world)], [CHAT, 'starting'])
  renameSync(`${world.t3.t3Database}.away`, world.t3.t3Database)
  world.t3.settle(CHAT)
  await world.run(MINUTE)
  assert.deepEqual([world.chat(), stateOfTry(world), world.sends], [CHAT, 'started', 0])
})

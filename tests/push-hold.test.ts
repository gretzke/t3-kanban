import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { HUMAN } from '../src/server/app.ts'
import { openDatabase } from '../src/server/db.ts'
import { notifyStandingFailed, notifyStandingLimit, readNotifications } from '../src/server/notifications.ts'
import { refreshChats } from '../src/server/outbox.ts'
import { projectById } from '../src/server/projects.ts'
import { createPush } from '../src/server/push.ts'
import { answerQuestion, askQuestion, askStandingQuestion, withdrawQuestion } from '../src/server/questions.ts'
import { editStanding, endByTime } from '../src/server/standing.ts'
import { moveTicket } from '../src/server/tickets.ts'
import { dayOf } from '../src/shared/time.ts'
import { DEMO } from './harness.ts'
import { Device } from './push-device.ts'
import { HOUR, MINUTE, ScheduleApp, until } from './schedule-app.ts'
import { AGENT, StandingApp } from './standing-app.ts'

const PUBLIC = 'https://board.example'
const LOCAL = 'http://127.0.0.1:4999'
const QUESTION = {
  question: 'Which colour?', options: ['Red', 'Blue'], context: '', recommended: null,
  ticketKey: null, blocking: false, mediaIds: [],
}

function inbox(world: ScheduleApp, origin = PUBLIC) {
  const { app } = world
  // The test decides when each worker runs.
  app.db.onChange = () => {}
  const sent: string[] = []
  const signal = { reads: 0, present: async () => true, status: 201 }
  const worker = () => createPush(app, async (endpoint) => {
    sent.push(new URL(endpoint).pathname)
    return { status: signal.status, reason: null, retryAfter: null }
  }, () => {
    signal.reads++
    return signal.present()
  })
  let push = worker()
  const subscribe = (name: string, origin: string) =>
    push.subscribe(HUMAN, origin, new Device(`https://web.push.apple.com/${name}`).body())
  const phone = subscribe('phone', origin)
  return {
    app, world, signal, sent, subscribe, phone,
    get push() { return push },
    get jobs() {
      return app.db.all<{ state: string }>('SELECT state FROM push_jobs ORDER BY id').map(({ state }) => state)
    },
    ask: () => askQuestion(app, AGENT, projectById(app, DEMO), QUESTION).key,
    answer: (key: string) => answerQuestion(app, HUMAN, key, { option: 0 }),
    async pump() {
      push.pump()
      await setImmediate()
    },
    async tick(ms: number) {
      world.advance(ms)
      push.tick()
      await setImmediate()
    },
    async restart() {
      app.db.close()
      app.db = await openDatabase(app.home)
      push = worker()
    },
  }
}

const open = async (t: TestContext, origin?: string) => inbox(await ScheduleApp.open(t), origin)

for (const reason of ['answered', 'withdrawn', 'read', 'left Review']) {
  test(`no push when the notification ends after four minutes: ${reason}`, async (t) => {
    const box = await open(t)
    const { app, world } = box
    let key: string
    if (reason === 'left Review') {
      key = world.create('Ready', { status: 'backlog' })
      world.claim(key)
      moveTicket(app, AGENT, key, { status: 'review' })
    } else key = box.ask()
    await box.pump()
    assert.deepEqual(box.sent, [])
    world.advance(4 * MINUTE)
    if (reason === 'answered') box.answer(key)
    if (reason === 'withdrawn') await withdrawQuestion(app, AGENT, key, null)
    if (reason === 'read') readNotifications(app, HUMAN, 'all')
    if (reason === 'left Review') moveTicket(app, HUMAN, key, { status: 'done' })
    await box.pump()
    assert.deepEqual(box.jobs, ['pending'])
    await box.tick(6 * MINUTE)
    assert.deepEqual(box.sent, [])
    assert.deepEqual(box.jobs, ['skipped'])
  })
}

test('the board asks at once at the computer and the normal question waits', async (t) => {
  const box = await open(t)
  const { app } = box
  box.ask()
  askQuestion(app, AGENT, projectById(app, DEMO), { ...QUESTION, blocking: true })
  await box.pump()
  assert.deepEqual(box.jobs, ['pending', 'sent'])
  assert.deepEqual(box.sent, ['/phone'])
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.jobs, ['sent', 'sent'])
  assert.deepEqual(box.sent, ['/phone', '/phone'])
})

test('the direct push of a question older than a day is still new', async (t) => {
  const box = await open(t)
  const { app, world } = box
  world.registerChat('main')
  askQuestion(app, { type: 'agent', threadId: 'main' }, projectById(app, DEMO), { ...QUESTION, blocking: true })
  assert.deepEqual(box.jobs, [])
  world.advance(25 * HOUR)
  refreshChats(app)
  await box.pump()
  assert.deepEqual(box.jobs, ['sent'])
  assert.deepEqual(box.sent, ['/phone'])
})

test('an open question waits five minutes at the computer', async (t) => {
  const box = await open(t)
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, [])
  await box.tick(5 * MINUTE - 1000)
  assert.deepEqual(box.sent, [])
  await box.tick(1000)
  assert.deepEqual(box.sent, ['/phone'])
  await box.tick(MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

test('away from the start needs no tick', async (t) => {
  const box = await open(t)
  box.signal.present = async () => false
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
})

test('leaving after two minutes releases the push on the next tick', async (t) => {
  const box = await open(t)
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, [])
  box.signal.present = async () => false
  await box.tick(2 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

test('a rejected reading is logged and the push still goes out at the end of the wait', async (t) => {
  const box = await open(t)
  box.signal.present = async () => { throw new Error('Rejected') }
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, [])
  assert.ok(box.world.logs.some(({ event }) => event === 'push.hold'))
  await box.tick(MINUTE)
  assert.equal(box.signal.reads, 2)
  assert.deepEqual(box.sent, [])
  await box.tick(4 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

test('zero minutes switches off the wait and the reading', async (t) => {
  const box = await open(t)
  box.app.config.pushHoldMinutes = 0
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
  assert.equal(box.signal.reads, 0)
})

test('a restart keeps the time of the notification', async (t) => {
  const box = await open(t)
  box.ask()
  await box.pump()
  box.world.advance(2 * MINUTE)
  await box.restart()
  await box.tick(0)
  assert.equal(box.signal.reads, 2)
  await box.tick(3 * MINUTE - 1)
  assert.deepEqual(box.sent, [])
  await box.tick(1)
  assert.deepEqual(box.sent, ['/phone'])
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

for (const answered of [false, true]) {
  test(`after three hours of sleep the question is ${answered ? 'answered' : 'open'}`, async (t) => {
    const box = await open(t)
    const key = box.ask()
    await box.pump()
    assert.deepEqual(box.sent, [])
    box.world.advance(3 * HOUR)
    if (answered) box.answer(key)
    await box.tick(0)
    assert.deepEqual(box.sent, answered ? [] : ['/phone'])
    assert.deepEqual(box.jobs, [answered ? 'skipped' : 'sent'])
  })
}

test('only the two devices at the local addresses get a push at once', async (t) => {
  const box = await open(t)
  box.subscribe('tablet', PUBLIC)
  box.subscribe('local', LOCAL)
  box.subscribe('browser', 'http://localhost:4999')
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent.toSorted(), ['/browser', '/local'])
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.sent.toSorted(), ['/browser', '/local', '/phone', '/tablet'])
})

test('a second question gets its own five minutes', async (t) => {
  const box = await open(t)
  const first = box.ask()
  await box.pump()
  box.world.advance(MINUTE)
  box.ask()
  await box.pump()
  box.answer(first)
  await box.tick(4 * MINUTE)
  assert.deepEqual(box.jobs, ['skipped', 'pending'])
  assert.deepEqual(box.sent, [])
  await box.tick(MINUTE)
  assert.deepEqual(box.jobs, ['skipped', 'sent'])
  assert.deepEqual(box.sent, ['/phone'])
})

test('coming back to the computer does not delay a retry', async (t) => {
  const box = await open(t)
  box.signal.present = async () => false
  box.signal.status = 500
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
  box.signal.present = async () => true
  box.signal.status = 201
  await box.restart()
  await box.tick(9999)
  assert.deepEqual(box.sent, ['/phone'])
  await box.tick(1)
  assert.deepEqual(box.sent, ['/phone', '/phone'])
  assert.equal(box.signal.reads, 1)
})

test('no reading without a job or with only an ended notification', async (t) => {
  const box = await open(t)
  await box.tick(0)
  box.answer(box.ask())
  await box.tick(MINUTE)
  assert.deepEqual(box.jobs, ['pending'])
  assert.equal(box.signal.reads, 0)
})

test('a local device alone needs no reading', async (t) => {
  const box = await open(t, LOCAL)
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
  assert.equal(box.signal.reads, 0)
})

test('one tick releases more pushes than there are places for requests', async (t) => {
  const box = await open(t)
  for (let i = 0; i < 7; i++) box.ask()
  await box.pump()
  assert.deepEqual(box.sent, [])
  box.signal.present = async () => false
  await box.tick(MINUTE)
  await until('all seven jobs', () => box.jobs.every((state) => state === 'sent'))
  assert.equal(box.sent.length, 7)
  assert.equal(box.signal.reads, 2)
})

async function duringReading(t: TestContext) {
  const box = await open(t)
  const { promise, resolve } = Promise.withResolvers<boolean>()
  box.signal.present = () => promise
  const key = box.ask()
  await box.pump()
  assert.equal(box.signal.reads, 1)
  return { box, key, resolve }
}

test('an answer during a reading prevents the push', async (t) => {
  const { box, key, resolve } = await duringReading(t)
  box.answer(key)
  resolve(false)
  await setImmediate()
  assert.deepEqual(box.sent, [])
  assert.deepEqual(box.jobs, ['skipped'])
})

test('a reading covers only the notifications that existed when it started', async (t) => {
  const { box, resolve } = await duringReading(t)
  box.ask()
  await box.pump()
  assert.equal(box.signal.reads, 1)
  box.signal.present = async () => true
  resolve(false)
  await setImmediate()
  assert.equal(box.signal.reads, 2)
  assert.deepEqual(box.sent, ['/phone'])
  assert.deepEqual(box.jobs, ['sent', 'pending'])
})

test('pumps and a tick during one reading start no other reading', async (t) => {
  const { box, resolve } = await duringReading(t)
  await box.pump()
  await box.tick(MINUTE)
  await box.pump()
  resolve(false)
  await setImmediate()
  assert.equal(box.signal.reads, 1)
  assert.deepEqual(box.sent, ['/phone'])
})

test('the wait ends even if the reading never ends', async (t) => {
  const { box } = await duringReading(t)
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

test('back after five seconds, the next notification waits', async (t) => {
  const box = await open(t)
  box.signal.present = async () => false
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
  box.world.advance(5000)
  box.signal.present = async () => true
  box.ask()
  await box.pump()
  assert.deepEqual(box.jobs, ['sent', 'pending'])
  assert.equal(box.signal.reads, 2)
})

test('changes of the board cause no new reading until the next tick', async (t) => {
  const box = await open(t)
  box.ask()
  await box.pump()
  for (let i = 0; i < 10; i++) {
    box.world.create('Other work', { status: 'backlog' })
    await box.pump()
  }
  assert.equal(box.signal.reads, 1)
  await box.tick(30_000)
  assert.equal(box.signal.reads, 2)
})

test('a new job with the id of a released job waits too', async (t) => {
  const box = await open(t)
  box.signal.present = async () => false
  box.ask()
  await box.pump()
  box.push.unsubscribe(HUMAN, box.phone.endpointHash)
  box.subscribe('phone', PUBLIC)
  box.signal.present = async () => true
  box.ask()
  await box.pump()
  assert.deepEqual(box.sent, ['/phone'])
  assert.deepEqual(box.jobs, ['pending'])
  assert.equal(box.signal.reads, 2)
})

test('after sleep the push worker sees the end of a task and of the day before the runner', async (t) => {
  const tasks = await StandingApp.open(t, false)
  const late = new Date()
  late.setHours(23, 58, 0, 0)
  t.mock.timers.setTime(late.getTime())
  const end = { kind: 'after' as const, minutes: 5 }
  const key = tasks.create({ end })
  tasks.start(key)
  const changed = tasks.create({ end })
  tasks.start(changed)
  const limited = tasks.create()
  tasks.start(limited)
  const box = inbox(tasks.world)
  askStandingQuestion(box.app, tasks.row(key), QUESTION)
  editStanding(box.app, AGENT, changed, { name: 'Changed task' })
  box.app.db.tx(() => notifyStandingLimit(box.app, { ...tasks.row(limited), name: 'Check' }, 20, dayOf(late)))
  await box.pump()
  assert.deepEqual(box.jobs, ['pending', 'pending', 'pending'])
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.jobs, ['skipped', 'skipped', 'skipped'])
  assert.deepEqual(box.sent, [])
})

test('the daily limit still gets a push while the last worker waits past the end', async (t) => {
  const tasks = await StandingApp.open(t)
  const morning = new Date()
  morning.setHours(33, 0, 0, 0)
  t.mock.timers.setTime(morning.getTime())
  tasks.worker.answer({ result: { result: 'done', log: 'Done' } })
  tasks.worker.news('First')
  const key = await tasks.started({ end: { kind: 'after', minutes: 17 }, intervalMinutes: 15, maxStartsPerDay: 1 })
  const box = inbox(tasks.world)
  tasks.worker.news('Last')
  await tasks.pass(15 * MINUTE)
  await box.pump()
  assert.deepEqual(box.jobs, ['pending'])
  await tasks.pass(3 * MINUTE)
  const { state, isEnding, waitsFor } = tasks.task(key)
  assert.deepEqual([state, isEnding, waitsFor], ['active', true, 'daily_limit'])
  assert.deepEqual(tasks.waiting(key), ['Last'])
  await box.tick(0)
  assert.deepEqual(box.sent, [])
  await box.tick(2 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

test('a failure that ended the task still gets its push after the end time', async (t) => {
  const tasks = await StandingApp.open(t, false)
  const key = tasks.create({ end: { kind: 'after', minutes: 5 } })
  tasks.start(key)
  const box = inbox(tasks.world)
  const task = tasks.row(key)
  tasks.world.advance(6 * MINUTE)
  box.app.db.tx(() => {
    endByTime(box.app, task.id)
    notifyStandingFailed(box.app, { ...task, name: 'Check' }, 1, 3, 'Ended')
  })
  await box.pump()
  await box.tick(5 * MINUTE)
  assert.deepEqual(box.sent, ['/phone'])
})

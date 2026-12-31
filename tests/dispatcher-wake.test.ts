import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryOfQuestion, retryDelivery, WAKE_QUERIES } from '../src/server/outbox.ts'
import { HUMAN } from '../src/server/app.ts'
import { removeDispatcher, renewOrHandOver, repairDispatcher, repairOfDelivery } from '../src/server/dispatcher.ts'
import { addCommits } from '../src/server/commits.ts'
import { lookUp } from '../src/server/lookup.ts'
import { projectById, projectView } from '../src/server/projects.ts'
import { boardState } from '../src/server/tickets.ts'
import { agentIn, AreaApp } from './area-app.ts'
import { agent, assertQuietChat, DISPATCHER, DispatcherApp } from './dispatcher-app.ts'
import { CHAT, DEMO } from './harness.ts'
import { MINUTE, until } from './schedule-app.ts'

/** The board starts a dispatcher again after a failed turn, and the user can order one more start. */

const FAILED = /^You are the dispatcher of Demo\. Your last turn failed, and nothing started after that, so the board wakes you\.\n\nThis thread began with this task:\n\n> You are the dispatcher\.\n/
const OFFLINE = 'This Mac has no internet connection. The board sends the message when it is back.'
const waits = { state: 'pending', reason: null, error: null }

const deliveryOf = (app: DispatcherApp, key: string) => {
  const { state, reason, error } = app.delivery(key)
  return { state, reason, error }
}

test('a failed turn: two wakes with their time between them, and only then the board shows the loss', async (t) => {
  const app = await DispatcherApp.open(t, 'claudeAgent')
  const { world } = app
  app.addTurn('failed')
  await app.passFailing(9)
  assert.equal(world.sends, 0)
  await app.passFailing(1)
  assert.equal(world.sends, 1)
  const key = world.create('Waits')
  await app.passFailing(9)
  assert.equal(world.sends, 1)
  assert.deepEqual([app.loss, deliveryOf(app, key)], [null, waits])
  await app.passFailing(1)
  assert.equal(world.sends, 2)
  await app.passFailing(9)
  // The second one went out a moment ago.
  assert.deepEqual([app.loss, deliveryOf(app, key)], [null, waits])
  await app.passFailing(1)
  assert.equal(app.loss, 'failed')
  assert.deepEqual(deliveryOf(app, key), { state: 'pending', reason: 'no_dispatcher', error: null })
  await app.passFailing(60)
  assert.equal(world.sends, 2)
  // The context stays.
  for (const message of app.messages()) assert.match(message, FAILED)
  assertQuietChat(world)
})

test('a completed turn after a wake: the dispatcher is back, and the next failure is a new one', async (t) => {
  const app = await DispatcherApp.open(t, 'codex')
  const { world } = app
  app.addTurn('failed')
  await app.passFailing(10)
  assert.equal(app.wakeCount, 1)
  await app.passFailing(9)
  app.completeTurns()
  const key = world.create('Waits')
  await app.pass(3)
  assert.deepEqual([app.loss, app.wakeCount, world.sends], [null, 0, 3])
  assert.match(app.messages()[2]!, new RegExp(`- ${key} Waits`))
  await app.failForGood()
  assert.deepEqual([app.loss, app.wakeCount, world.sends], ['failed', 2, 5])
  assertQuietChat(world)
})

test('a turn that completed and one that failed between two checks: the failure is a new one', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  await app.failForGood()
  app.t3.addTurn(DISPATCHER, { status: 'completed', endedAt: world.now(1000) })
  app.t3.addTurn(DISPATCHER, { status: 'failed', endedAt: world.now(2000) })
  await app.passFailing(1)
  assert.deepEqual([app.loss, app.wakeCount, world.sends], [null, 0, 2])
  await app.failForGood()
  assert.deepEqual([app.loss, app.wakeCount, world.sends], ['failed', 2, 4])
  assertQuietChat(world)
})

test('while the board cannot read whether a turn completed, it sends no more wakes', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  app.addTurn('failed')
  await app.passFailing(10)
  const { t3db } = world.app
  const hasCompletedSince = t3db.hasCompletedSince.bind(t3db)
  t3db.hasCompletedSince = () => null
  await app.passFailing(30)
  assert.deepEqual([app.loss, app.wakeCount, world.sends], [null, 1, 1])
  t3db.hasCompletedSince = hasCompletedSince
  await app.passFailing(1)
  assert.deepEqual([app.loss, app.wakeCount, world.sends], [null, 2, 2])
  assertQuietChat(world)
})

for (const at of ['the dispatcher', 'a ticket'] as const) {
  test(`a turn that completed before the click at ${at}: the dispatcher works, and the next failure is a new one`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    await app.failForGood()
    const key = world.create('Waits')
    await world.deliver()
    const click = () => (at === 'a ticket' ? app.repairAt(key) : app.repair())
    app.t3.addTurn(DISPATCHER, { status: 'completed', endedAt: world.now(1000) })
    const { t3db } = world.app
    const lastTurn = t3db.lastTurn.bind(t3db)
    t3db.lastTurn = () => null
    assert.throws(click, { code: 'unavailable', message: 'The board cannot read the threads of T3 Code' })
    t3db.lastTurn = lastTurn
    assert.deepEqual([app.loss, app.wakeCount], ['failed', 2])

    assert.throws(click, { code: 'conflict', message: 'The dispatcher works.' })
    assert.deepEqual([app.loss, app.wakeCount, app.wakes.length], [null, 0, 2])
    app.failTurns(1000)
    await world.deliver()
    assert.equal(app.delivery(key).state, 'sent')
    await app.passFailing(33)
    assert.deepEqual([app.loss, app.wakeCount, app.wakes.length], ['failed', 2, 4])
    assertQuietChat(world)
  })
}

test('a completed and a failed turn before the click: the board wakes the dispatcher itself again', async (t) => {
  const app = await DispatcherApp.open(t)
  await app.failForGood()
  app.t3.addTurn(DISPATCHER, { status: 'completed', endedAt: app.world.now(1000) })
  app.t3.addTurn(DISPATCHER, { status: 'failed', endedAt: app.world.now(2000) })
  assert.throws(() => app.repair(), { code: 'conflict', message: 'The dispatcher works.' })
  assert.deepEqual([app.loss, app.wakeCount, app.wakes.length], [null, 0, 2])
  await app.passFailing(12)
  assert.deepEqual([app.loss, app.wakeCount, app.wakes.length], [null, 1, 3])
  assertQuietChat(app.world)
})

test('a wake that waits while a turn completes and another one fails: the board starts to count again', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  world.isOnline = false
  app.addTurn('failed')
  await app.pass(30)
  // The board sees both turns only in the last look before the send.
  world.app.connection.isOnline = async () => {
    if (app.wakeCount === 1) {
      app.addTurn('completed', { endedAt: world.now(-12 * MINUTE) })
      app.addTurn('failed', { endedAt: world.now(-11 * MINUTE) })
    }
    return true
  }
  world.advance(MINUTE)
  await world.deliver()
  assert.deepEqual([app.wakes, app.wakeCount, world.sends], [[{ news: 'wake', body: 'failed', state: 'cancelled' }], 0, 0])
  await app.passFailing(1)
  assert.deepEqual([app.wakes.length, app.wakeCount, world.sends], [2, 1, 1])
  assertQuietChat(world)
})

test('a new failure while a wake waits: the wake goes out only after the time for that failure', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  world.isOnline = false
  app.addTurn('failed')
  await app.pass(12)
  assert.deepEqual(app.wakes, [{ news: 'wake', body: 'failed', state: 'pending' }])
  app.addTurn('failed', { resetAt: world.now(5 * MINUTE) })
  world.isOnline = true
  const key = world.create('Waits')
  await app.passFailing(14)
  assert.deepEqual([world.sends, app.loss, deliveryOf(app, key)], [0, null, waits])
  await app.passFailing(2)
  assert.deepEqual([world.sends, app.wakes.length], [1, 1])
  assertQuietChat(world)
})

test('the wake that the user ordered goes out at once, also after a new failure', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  await app.failForGood()
  world.isOnline = false
  app.repair()
  await app.pass(1)
  app.addTurn('failed')
  world.isOnline = true
  await app.passFailing(1)
  assert.equal(world.sends, 3)
  assertQuietChat(world)
})

test('while the second wake waits or is on its way, the board shows no loss, but why the tickets wait', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  app.addTurn('failed')
  await app.passFailing(19)
  world.isOnline = false
  await app.passFailing(30)
  const key = world.create('Waits')
  assert.deepEqual([app.loss, world.sends, deliveryOf(app, key)], [null, 1, { ...waits, error: OFFLINE }])
  world.isOnline = true
  app.t3.behave({ send: { isHeld: true }, turn: { status: 'failed', endedAt: world.now(MINUTE) } })
  const passed = app.pass(1)
  await until('the second wake', () => world.sends === 2)
  assert.deepEqual([app.wakes.at(-1)!.state, app.loss, deliveryOf(app, key)], ['sending', null, waits])
  app.failTurns()
  await passed
  assert.deepEqual([app.loss, deliveryOf(app, key)], [null, waits])
  await app.passFailing(11)
  assert.deepEqual([app.loss, world.sends], ['failed', 2])
  assertQuietChat(world)
})

for (const by of ['the outbox', 'the watch']) {
  test(`a dispatcher that works again while its wake waits gets none, seen by ${by}`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    world.isOnline = false
    app.addTurn('failed')
    await app.pass(10)
    assert.deepEqual(app.wakes, [{ news: 'wake', body: 'failed', state: 'pending' }])
    const key = world.create('Waits')
    app.addTurn('completed')
    if (by === 'the watch') await app.pass(1)
    world.isOnline = true
    world.advance(MINUTE)
    await world.deliver()
    await app.pass(1)
    assert.deepEqual(app.wakes, [{ news: 'wake', body: 'failed', state: 'cancelled' }])
    assert.equal(app.messages().length, 1)
    assert.match(app.messages()[0]!, new RegExp(`- ${key} Waits`))
    assert.deepEqual([app.loss, app.wakeCount], [null, 0])
    assertQuietChat(world)
  })
}

test('a wake of a settled chat waits for the reopen', async (t) => {
  const app = await DispatcherApp.open(t)
  app.t3.settle(CHAT)
  app.addTurn('failed')
  await app.pass(30)
  assert.deepEqual([app.wakes, app.loss], [[], null])
  app.t3.settle(CHAT, false)
  await app.pass(1)
  assert.equal(app.messages().length, 1)
  assert.match(app.messages()[0]!, FAILED)
  assertQuietChat(app.world)
})

test('archived while a wake waits: the wake is cancelled, the board shows the loss, and the button asks the chat', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  world.isOnline = false
  app.addTurn('failed')
  await app.pass(12)
  app.archive()
  await app.pass(1)
  assert.deepEqual([app.loss, app.wakes[0]!.state], ['gone', 'cancelled'])
  world.isOnline = true
  await app.pass(20)
  assert.equal(world.sends, 0)
  assertQuietChat(world)
  app.repair()
  await world.deliver()
  assert.deepEqual([app.messages().length, app.messages(CHAT).length], [0, 1])
})

/* The button. */

test('after failed wakes the first click wakes the dispatcher, and the second one asks the chat', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  await app.failForGood()
  assert.equal(app.project.dispatcher!.lost!.isRepairing, false)
  assert.throws(() => app.repair(agent(DISPATCHER)), { code: 'forbidden' })
  app.repair()
  assert.throws(() => app.repair(), { code: 'conflict', message: 'The board already starts the dispatcher.' })
  assert.deepEqual([app.loss, app.project.dispatcher!.lost!.isRepairing], ['failed', true])
  await app.passFailing(10)
  assert.equal(world.sends, 3)
  assert.match(app.messages()[2]!, FAILED)
  assert.equal(app.project.dispatcher!.lost!.isRepairing, true)
  // Only the time ends it, and the open board has to hear of that.
  let changes = 0
  const { db } = world.app
  const { onChange } = db
  db.onChange = (event) => {
    if (event.topics.includes('projects')) changes++
    onChange(event)
  }
  await app.passFailing(1)
  db.onChange = onChange
  assert.ok(changes > 0)
  assert.deepEqual([app.loss, app.project.dispatcher!.lost!.isRepairing], ['failed', false])
  assertQuietChat(world)

  app.repair()
  assert.equal(app.project.dispatcher!.lost!.isRepairing, true)
  await app.passFailing(9)
  assert.throws(() => app.repair(), { message: 'The board already starts the dispatcher.' })
  await app.passFailing(2)
  assert.deepEqual([world.sends, app.messages().length, app.messages(CHAT).length], [4, 3, 1])
  assert.equal(app.project.dispatcher!.lost!.isRepairing, false)
  app.repair()
  await world.deliver()
  assert.equal(app.messages(CHAT).length, 2)
})

test('the first click helps: the dispatcher gets what waited, and the chat hears nothing', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  await app.failForGood()
  const key = world.create('Waits')
  app.completeTurns()
  const delivery = app.repairAt(key)
  assert.deepEqual([delivery.state, delivery.reason], ['pending', 'no_dispatcher'])
  await app.pass(2)
  assert.deepEqual([app.loss, app.wakeCount, app.delivery(key).state], [null, 0, 'sent'])
  assert.throws(() => app.repairAt(key), { code: 'conflict', message: 'The dispatcher works.' })
  assertQuietChat(world)
})

test('archived after the first click: the button asks the chat at once', async (t) => {
  const app = await DispatcherApp.open(t)
  await app.failForGood()
  app.repair()
  await app.passFailing(1)
  app.archive()
  await app.pass(1)
  assert.deepEqual([app.loss, app.project.dispatcher!.lost!.isRepairing], ['gone', false])
  app.repair()
  await app.world.deliver()
  assert.deepEqual([app.messages().length, app.messages(CHAT).length], [3, 1])
})

for (const [name, problem] of Object.entries({
  'the thread waits for an answer of the user': { reason: 'thread_input', error: null },
  'the Mac is offline': { reason: null, error: OFFLINE },
})) {
  test(`after the click, ${name}: the ticket shows why the wake waits, and a retry sends it`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    await app.failForGood()
    const key = world.create('Waits')
    const block = (isBlocked: boolean) => {
      if (problem.error === null) app.t3.setPending(DISPATCHER, isBlocked)
      else world.isOnline = !isBlocked
    }
    assert.equal(app.delivery(key).reason, 'no_dispatcher')
    block(true)
    const { id } = app.repairAt(key)
    await world.deliver()
    assert.equal(app.loss, 'failed')
    assert.deepEqual(deliveryOf(app, key), { state: 'pending', ...problem })
    block(false)
    app.completeTurns()
    await world.deliver()
    assert.equal(world.sends, 2)
    retryDelivery(world.app, HUMAN, id)
    await world.deliver()
    assert.match(app.messages()[2]!, FAILED)
    await app.pass(1)
    assert.equal(app.delivery(key).state, 'sent')
    assertQuietChat(world)
  })
}

test('a list reads the wake of a dispatcher only once', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  world.isOnline = false
  app.addTurn('failed')
  await app.pass(12)
  for (const title of ['One', 'Two', 'Three']) world.create(title)
  const { db } = world.app
  const get = db.get.bind(db)
  let reads = 0
  db.get = ((query: string, ...values: []) => {
    if (query === WAKE_QUERIES.openWake) reads++
    return get(query, ...values)
  }) as typeof db.get
  const { tickets } = boardState(world.app, HUMAN)
  assert.deepEqual(tickets.map(({ delivery }) => delivery!.error), [OFFLINE, OFFLINE, OFFLINE])
  assert.equal(reads, 1)

  for (const [index, { key }] of tickets.entries()) {
    const commit = { hash: String(index).repeat(40), patchId: null, subject: key, committedAt: world.now(), files: ['a.ts'] }
    addCommits(world.app, agent('worker'), key, [commit])
    app.answeredQuestion(DISPATCHER, 'Which color?', key)
  }
  reads = 0
  const found = lookUp(world.app, HUMAN, DEMO, { path: 'a.ts' }).tickets
  assert.deepEqual(found.map(({ questions }) => questions[0]!.delivery!.error), [OFFLINE, OFFLINE, OFFLINE])
  assert.equal(reads, 1)
})

test('the button cannot ask a chat that does not work, and there must be a loss that the board shows', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  const refused = (message: string) => assert.throws(() => app.repair(), { code: 'conflict', message })
  refused('The dispatcher works.')
  app.addTurn('failed')
  await app.pass(1)
  refused('The dispatcher works.')
  app.archive()
  await app.pass(1)
  app.t3.settle(CHAT)
  refused('The orchestrator chat is settled in T3 Code.')
  app.t3.settle(CHAT, false)
  app.archive(CHAT)
  refused('Choose an orchestrator chat first.')
  app.archive(CHAT, false)
  world.app.db.run("INSERT INTO chat_starts (project_id, ref, state, origin, attempt_at) VALUES (?, 'kb-ordered', 'requested', 'user', '')", DEMO)
  refused('The board is starting an orchestrator chat for Demo.')
  world.app.db.run("UPDATE chat_starts SET state = 'failed'")
  removeDispatcher(world.app, agent(CHAT), projectById(world.app, DEMO))
  refused('Demo has no dispatcher.')
  assertQuietChat(world)
})

test('a wake needs no chat, so the first click works also with an archived one', async (t) => {
  const app = await DispatcherApp.open(t)
  app.archive(CHAT)
  await app.failForGood()
  assert.equal(app.world.sends, 2)
  app.repair()
  await app.passFailing(11)
  assert.equal(app.world.sends, 3)
  assert.throws(() => app.repair(), { message: 'Choose an orchestrator chat first.' })
  assertQuietChat(app.world)
})

test('the button at a ticket of a sub-project and at an answer starts the dispatcher that they wait for', async (t) => {
  for (const kind of ['ticket', 'answer'] as const) {
    await t.test(kind, async (t) => {
      const a = await AreaApp.open(t, [null])
      a.addDispatcher(null)
      a.end('main-d')
      await a.minutes(1)
      const key = a.create('Web')
      a.answer('main-d')
      const answer = deliveryOfQuestion(a.app, 1)!
      const { id } = kind === 'ticket' ? a.delivery(key)! : answer
      assert.throws(() => repairOfDelivery(a.app, agentIn('main'), id), { code: 'forbidden' })
      assert.equal(repairOfDelivery(a.app, HUMAN, id).reason, 'no_dispatcher')
      await a.deliver()
      assert.equal(a.t3.messages('main').length, 1)
      assert.match(a.t3.messages('main')[0]!, /The dispatcher of Demo is archived or deleted\./)
    })
  }
})

test('the button at an answer starts the dispatcher of the sub-project that asked, not the one of the main part', async (t) => {
  const a = await AreaApp.open(t, ['Web'])
  a.addDispatcher('Web')
  a.end('web')
  a.t3.addTurn('web-d', { status: 'failed', endedAt: a.world.now() })
  await a.minutesFailing(31)
  a.answer('web-d')
  const { id, reason } = deliveryOfQuestion(a.app, 1)!
  assert.equal(reason, 'no_dispatcher')
  repairOfDelivery(a.app, HUMAN, id)
  await a.deliver()
  assert.equal(a.t3.messages('web-d').filter((message) => message.startsWith('You are the dispatcher of Demo / Web.')).length, 3)
})

test('the button at a ticket of a sub-project works at once after the user reopened its chat', async (t) => {
  const a = await AreaApp.open(t, [null, 'Web'])
  a.addDispatcher(null)
  a.addDispatcher('Web')
  a.end('web-d')
  a.end('web')
  await a.minutes(1)
  const key = a.create('Web')
  const { id } = a.delivery(key)!
  a.end('web', false)
  assert.equal(repairOfDelivery(a.app, HUMAN, id).reason, 'no_dispatcher')
  await a.deliver()
  assert.match(a.t3.messages('web')[0]!, /The dispatcher of Demo \/ Web is archived or deleted\./)
  assert.deepEqual(a.t3.messages('main'), [])
})

test('the button at a message to another thread does nothing', async (t) => {
  const a = await AreaApp.open(t, [null])
  a.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  a.wait('worker')
  a.answer('worker')
  const { id } = deliveryOfQuestion(a.app, 1)!
  assert.throws(() => repairOfDelivery(a.app, HUMAN, id), { message: 'This message does not wait for a dispatcher.' })
})

/* A sub-project. */

for (const chat of ['live', 'archived']) {
  test(`the dispatcher of a sub-project with a chat that is ${chat}: two wakes, then the button of the sub-project`, async (t) => {
    const a = await AreaApp.open(t, [null, 'Web'])
    a.addDispatcher(null)
    a.addDispatcher('Web')
    if (chat === 'archived') a.end('web')
    const area = { projectId: DEMO, subProjectId: a.id('Web') }
    const lost = () => projectView(a.app, DEMO).subProjects.find(({ id }) => id === area.subProjectId)!.dispatcher!.lost
    a.t3.addTurn('web-d', { status: 'failed', endedAt: a.world.now() })
    await a.minutesFailing(29)
    assert.equal(lost(), null)
    await a.minutesFailing(2)
    assert.equal(a.t3.messages('web-d').length, 2)
    for (const message of a.t3.messages('web-d')) assert.match(message, /^You are the dispatcher of Demo \/ Web\. Your last turn failed, /)
    assert.deepEqual([lost()!.reason, lost()!.isRepairing], ['failed', false])
    assert.throws(() => repairDispatcher(a.app, HUMAN, { projectId: DEMO, subProjectId: null }), { message: 'The dispatcher works.' })
    repairDispatcher(a.app, HUMAN, area)
    await a.minutesFailing(11)
    assert.equal(a.t3.messages('web-d').length, 3)
    assertQuietChat(a.world, ['main', 'web', 'main-d'])
    if (chat === 'archived') {
      assert.throws(() => repairDispatcher(a.app, HUMAN, area), { message: 'Choose an orchestrator chat first.' })
      return
    }
    repairDispatcher(a.app, HUMAN, area)
    await a.deliver()
    assert.match(a.t3.messages('web')[0]!, /The dispatcher of Demo \/ Web failed, /)
    assert.deepEqual([a.t3.messages('main'), a.t3.messages('main-d')], [[], []])
  })
}

test('a sub-project whose dispatcher handed over and got no successor gets it back', async (t) => {
  const a = await AreaApp.open(t, [null, 'Web'])
  a.addDispatcher('Web')
  renewOrHandOver(a.app, agentIn('web-d'), projectById(a.app, DEMO))
  await a.minutes(11)
  assert.equal(a.t3.messages('web-d').length, 1)
  assert.match(a.t3.messages('web-d')[0]!, /^You are the dispatcher of Demo \/ Web\. You handed over, /)
  assertQuietChat(a.world, ['main', 'web'])
})

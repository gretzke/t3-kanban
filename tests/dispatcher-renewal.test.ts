import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { deliveryOfQuestion, retryDelivery } from '../src/server/outbox.ts'
import { HUMAN } from '../src/server/app.ts'
import { renewOrHandOver } from '../src/server/dispatcher.ts'
import { projectById } from '../src/server/projects.ts'
import { addComment } from '../src/server/tickets.ts'
import { agentIn, AreaApp } from './area-app.ts'
import { assertQuietChat, DISPATCHER, DispatcherApp, RENEW_COMMANDS, RENEW_TEXT, TASK } from './dispatcher-app.ts'
import { CHAT, DEMO } from './harness.ts'
import { MINUTE, until } from './schedule-app.ts'

/** A dispatcher with a large context gets an empty one in the same thread, and then a message to continue. */

const RENEWS =
  'Your context has 132k tokens, so the board gives you an empty one in this thread. Do the work of this message first, or write it into its ticket, and move a closed ticket with open work back to Todo. Then write the state of all open work into the tickets: decisions, the threads of your agents and what you expect from them. Your agents can continue, and their end still wakes you. Then run `kanban dispatcher renew`. It tells you how to end the turn.'
const LAST_LINE = 'Do the work and update the board. Then end the turn with one short sentence. The user does not read it.'

const firstMessage = (reason: string, task: string) => `You are the dispatcher of Demo. ${reason}

${task}

You are still registered, in the same thread. If the task, or a file that it names, tells you to end a turn with REPLACE or to start a fresh dispatcher, do not do that any more. The output of \`kanban dispatcher renew\` tells you how to end the turn.

1. Read the files and skills that the task names, also \`orchestrator\` and \`kanban\`, if you do not know them now.
2. \`kanban dispatcher\` shows the last messages of the orchestrator chat. \`kanban list\`, \`kanban agents\` and \`kanban question list\` show the work.
3. An agent can have ended in the meantime. For each ticket in In progress, look at its comments and at the agent that works on it. If that agent ended, read its last message and continue from there. Do not start a second agent for a ticket.
4. Continue the work. Then end the turn with one short sentence. The user does not read it.

The kanban board sent this message. The user did not write it.
Reference: REF`

const quoted = (task: string) => `This thread began with this task:\n\n${task}`
const RENEWED = firstMessage('Your context was large, so the board emptied it.', quoted('> You are the dispatcher.\n>\n> Read docs/dispatcher.md first.'))

const DRIVERS = ['claudeAgent', 'codex'] as const
const COMPLETED = { turn: { status: 'completed' } }
const withoutRef = (message: string) => message.replace(/kb-[0-9a-f]{12}$/, 'REF')
const isWakeText = (message: string) => message.startsWith('You are the dispatcher of ')
const setContext = (app: DispatcherApp, usedTokens: number) =>
  app.t3.agents.addTurn(DISPATCHER, { usedTokens, maxTokens: 1_000_000 })
const lineBeforeRef = (message: string) => message.split('\n').at(-2)

/** Each part is in exactly one message, and the messages with them came after the first ones. */
function assertOnce(messages: string[], after: number, parts: string[]): void {
  for (const part of parts) assert.equal(messages.join('\n').split(part).length, 2, part)
  for (const part of parts) assert.ok(messages.findIndex((message) => message.includes(part)) >= after, part)
}

for (const driver of DRIVERS) {
  test(`${driver}: the message asks for the renewal, and then come the command, the first message and all others`, async (t) => {
    const app = await DispatcherApp.open(t, driver)
    const { world } = app
    setContext(app, 132_400)
    const large = world.create('Large')
    await world.deliver()
    assert.equal(lineBeforeRef(app.messages()[0]!), RENEWS)
    world.claim(large)
    // Its agents do not matter.
    app.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, world.now())

    const other = world.create('Other', { status: 'backlog' })
    const before = world.create('Before')
    assert.equal(app.handOver(), RENEW_TEXT)
    assert.equal(app.project.dispatcher!.id, DISPATCHER)
    assert.ok(!app.project.dispatcher!.hasHandedOver)
    const urgent = world.create('Now', { priority: 'urgent' })
    app.note('Early note')
    const question = app.answeredQuestion(DISPATCHER, 'Which color?')

    // More comes while the command is on its way.
    app.t3.behave({ send: { isHeld: true }, turn: { status: 'completed' } })
    const delivered = world.deliver()
    await until('the command', () => world.sends === 2)
    const late = world.create('Later', { priority: 'urgent' })
    app.answeredQuestion(CHAT, 'Which size?')
    addComment(world.app, HUMAN, other, { clientId: null, body: 'Look here', mediaIds: [] })
    app.completeTurns()
    await delivered
    await world.deliver()

    const [, command, first, ...rest] = app.messages()
    assert.match(command!, RENEW_COMMANDS[driver])
    assert.equal(withoutRef(first!), RENEWED)
    assert.equal(app.messages().filter(isWakeText).length, 1)
    const parts = [`- ${before} Before`, `- ${urgent} Now`, `- ${late} Later`, 'Early note', 'Look here', `question ${question} on`, 'Which size?']
    assertOnce(app.messages(), 3, parts)
    assert.equal(rest.length, new Set(rest).size)
    assert.deepEqual(app.wakes.map(({ news, state }) => [news, state]), [['clear', 'sent'], ['wake', 'sent']])
    assert.equal(world.ticket(other).status, 'backlog')
    assert.ok(world.logs.some(({ event }) => event === 'dispatcher.renews'))
    assertQuietChat(world)
  })
}

test('the task in the first message: cut after 8000 characters, or a hint if the board cannot read it', async (t) => {
  const app = await DispatcherApp.open(t, 'claudeAgent')
  const setText = (sql: string, ...values: string[]) =>
    app.t3.agents.run(`UPDATE orchestration_v2_projection_messages SET payload_json = ${sql} WHERE run_id IS NULL`, ...values)
  const next = async () => {
    app.world.advance(31 * MINUTE)
    app.handOver()
    await app.world.deliver()
    return withoutRef(app.messages().at(-1)!)
  }
  const reason = 'Your context was large, so the board emptied it.'
  setText("json_object('text', ?)", `${'a'.repeat(8000)}`)
  assert.equal(await next(), firstMessage(reason, quoted(`> ${'a'.repeat(8000)}`)))
  setText("json_object('text', ?)", `${'a'.repeat(8000)}b`)
  const hint = '(cut, read the first message of this thread with `t3_thread_read`)'
  assert.equal(await next(), firstMessage(reason, quoted(`> ${'a'.repeat(8000)}\n\n${hint}`)))
  setText("'{}'")
  assert.equal(await next(), firstMessage(reason, 'Read the first message of this thread with `t3_thread_read`. It has your task.'))
  assertQuietChat(app.world)
})

test('another provider hands over, and without a next dispatcher the board wakes the old one', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  assert.match(app.handOver(), /end your turn with exactly this text: REPLACE/)
  await app.pass(9)
  const key = world.create('Waits')
  await world.deliver()
  assert.deepEqual([app.messages(), app.wakes], [[], []])
  assert.deepEqual({ ...app.delivery(key), id: 0 }, { id: 0, state: 'pending', reason: null, error: null })
  await app.pass(1)
  const [first, second, ...others] = app.messages()
  assert.equal(
    withoutRef(first!),
    firstMessage('You handed over, but no new dispatcher started, so you continue.', quoted('> You are the dispatcher.\n>\n> Read docs/dispatcher.md first.')),
  )
  assert.match(second!, new RegExp(`- ${key} Waits`))
  assert.deepEqual(others, [])
  assert.equal(app.loss, null)
  assert.throws(() => app.register('second', false), /Demo already has a dispatcher: /)
  assert.equal(app.project.dispatcher!.id, DISPATCHER)
  await app.pass(30)
  assert.equal(app.messages().length, 2)
  assertQuietChat(world)
})

test('a dispatcher that handed over with its old instructions gets an empty context if the board knows the command', async (t) => {
  const app = await DispatcherApp.open(t)
  app.handOver()
  app.t3.agents.setDriver(DISPATCHER, 'claudeAgent')
  // The old text again, because its buffer can still start the next one.
  assert.match(app.handOver(), /REPLACE/)
  await app.pass(10)
  const [command, first] = app.messages()
  assert.match(command!, RENEW_COMMANDS.claudeAgent)
  assert.match(first!, /^You are the dispatcher of Demo\. You handed over, but no new dispatcher started, so the board emptied your context and you continue\.\n/)
  assert.throws(() => app.handOver(), /The board emptied your context 0 minutes ago\./)
  assertQuietChat(app.world)
})

test('a handover of another provider that is archived before the board takes it back is a loss', async (t) => {
  const app = await DispatcherApp.open(t)
  app.handOver()
  app.archive()
  await app.pass(9)
  assert.equal(app.loss, null)
  await app.pass(1)
  assert.equal(app.loss, 'gone')
  await app.pass(20)
  assert.deepEqual([app.messages(), app.wakes], [[], []])
  assertQuietChat(app.world)
})

/* Changes while the messages wait. */

test('the dispatcher registers again before the command and after the renewal: nothing is cancelled', async (t) => {
  const app = await DispatcherApp.open(t, 'codex')
  app.world.isOnline = false
  app.handOver()
  await app.pass(1)
  app.register(DISPATCHER, false)
  app.register(DISPATCHER, true)
  app.world.isOnline = true
  await app.pass(1)
  assert.equal(app.messages().length, 2)
  app.register(DISPATCHER, false)
  await app.pass(3)
  assert.equal(app.messages().length, 2)
  assert.deepEqual(app.wakes.map(({ state }) => state), ['sent', 'sent'])
  // The pause still counts.
  assert.throws(() => app.handOver(), /The board emptied your context 3 minutes ago\. Continue your work\. You can run this command again in 27 minutes\./)
  assertQuietChat(app.world)
})

interface Change {
  /** Who gets the ticket after it. */
  receiver: string
  make(app: DispatcherApp): void
}

const CHANGES: Record<string, Change> = {
  'another dispatcher registers': { receiver: 'second', make: (app) => app.register('second') },
  'the dispatcher is removed': { receiver: CHAT, make: (app) => app.remove() },
  'the user chooses another chat': { receiver: 'new-chat', make: (app) => app.world.registerChat('new-chat') },
}

for (const [name, { receiver, make }] of Object.entries(CHANGES)) {
  for (const sending of ['waits', 'does not arrive', 'arrives'] as const) {
    test(`${name} while the command ${sending}: no more of the renewal goes out`, async (t) => {
      const app = await DispatcherApp.open(t, 'claudeAgent')
      const { world } = app
      const isSending = sending !== 'waits'
      if (isSending) app.t3.behave({ send: { isHeld: true, ...(sending === 'arrives' ? {} : { fail: 'before' }) }, ...COMPLETED })
      else world.isOnline = false
      app.handOver()
      const key = world.create('Waits')
      const delivered = world.deliver()
      if (isSending) await until('the command', () => world.sends === 1)
      else await delivered
      make(app)
      app.completeTurns()
      world.isOnline = true
      await delivered
      await app.pass(3)
      assert.deepEqual(app.wakes.map(({ state }) => state), [sending === 'arrives' ? 'sent' : 'cancelled', 'cancelled'])
      assert.equal(app.messages().length, sending === 'arrives' ? 1 : 0)
      const [ticket, ...others] = app.messages(receiver)
      assert.match(ticket!, new RegExp(`- ${key} Waits`))
      assert.deepEqual(others, [])
      assertQuietChat(world, receiver === CHAT ? [] : [CHAT])
    })
  }
}

for (const isSending of [false, true]) {
  test(`a deleted sub-project cancels the renewal of its dispatcher${isSending ? ', also during a send that does not arrive' : ''}`, async (t) => {
    const a = await AreaApp.open(t, [null, 'Web'])
    a.addDispatcher('Web')
    a.t3.agents.setDriver('web-d', 'claudeAgent')
    if (!isSending) a.wait('web-d')
    renewOrHandOver(a.app, agentIn('web-d'), projectById(a.app, DEMO))
    if (isSending) await a.startSend(true)
    else await a.deliver()
    a.delete('Web')
    if (isSending) await a.finishSend()
    else a.wait('web-d', false)
    await a.minutes(3)
    const states = a.app.db.all<{ state: string }>("SELECT state FROM messages WHERE news IN ('clear', 'wake')").map(({ state }) => state)
    assert.deepEqual(states, ['cancelled', 'cancelled'])
    assert.deepEqual(a.got, {})
  })
}

test('a chat that somebody ordered and a settled one hold the renewal back', async (t) => {
  const a = await AreaApp.open(t, [null])
  a.addDispatcher(null)
  a.t3.agents.setDriver('main-d', 'claudeAgent')
  renewOrHandOver(a.app, agentIn('main-d'), projectById(a.app, DEMO))
  const key = a.create(null)
  a.app.db.run("INSERT INTO chat_starts (project_id, ref, state, origin, attempt_at) VALUES (?, 'kb-ordered', 'requested', 'user', '')", DEMO)
  await a.deliver()
  assert.equal(a.world.sends, 0)
  assert.equal(a.delivery(key)!.error, 'The board is starting an orchestrator chat for Demo.')
  a.app.db.run("UPDATE chat_starts SET state = 'failed'")
  a.settle('main')
  await a.deliver()
  assert.equal(a.world.sends, 0)
  assert.equal(a.delivery(key)!.error, 'The orchestrator chat is settled in T3 Code.')
  a.settle('main', false)
  await a.deliver()
  const [command, first, ticket, ...others] = a.t3.messages('main-d')
  assert.match(command!, RENEW_COMMANDS.claudeAgent)
  assert.ok(isWakeText(first!))
  assert.match(ticket!, new RegExp(`- ${key} `))
  assert.deepEqual(others, [])
  assertQuietChat(a.world, ['main'])
})

test('a renewal that had little effect: the board asks again only after the pause', async (t) => {
  const app = await DispatcherApp.open(t, 'codex')
  const { world } = app
  const askedAgain = async () => {
    world.create('One more')
    await world.deliver()
    return lineBeforeRef(app.messages().at(-1)!)
  }
  setContext(app, 132_400)
  assert.equal(await askedAgain(), RENEWS)
  app.handOver()
  await world.deliver()
  setContext(app, 132_400)
  assert.equal(await askedAgain(), LAST_LINE)
  await app.pass(29)
  assert.equal(await askedAgain(), LAST_LINE)
  assert.throws(() => app.handOver(), /You can run this command again in 1 minute\./)
  await app.pass(1)
  assert.equal(await askedAgain(), RENEWS)
  assert.equal(app.handOver(), RENEW_TEXT)
  await world.deliver()
  assert.equal(app.messages().filter((message) => message === '/compact').length, 2)
  assertQuietChat(world)
})

test('a dispatcher that works again renews itself although a wake for its failure waits', async (t) => {
  for (const driver of ['claudeAgent', null]) {
    await t.test(driver ?? 'another provider', async (t) => {
      const app = await DispatcherApp.open(t, driver)
      const { world } = app
      world.isOnline = false
      app.addTurn('failed')
      await app.pass(12)
      app.addTurn('running', { endedAt: null })
      const cancelled = { news: 'wake', body: 'failed', state: 'cancelled' }
      if (driver === null) {
        assert.match(app.handOver(), /end your turn with exactly this text: REPLACE/)
        assert.deepEqual(app.wakes, [cancelled])
        return
      }
      const renewal = [
        { news: 'clear', body: '/clear', state: 'pending' },
        { news: 'wake', body: 'renewed', state: 'pending' },
      ]
      for (let call = 0; call < 2; call++) {
        assert.equal(app.handOver(), RENEW_TEXT)
        assert.deepEqual(app.wakes, [cancelled, ...renewal])
      }
    })
  }
})

test('a wake for the failure that is on its way: no renewal yet', async (t) => {
  const app = await DispatcherApp.open(t, 'claudeAgent')
  const { world } = app
  app.addTurn('failed')
  await app.pass(9)
  app.t3.behave({ send: { isHeld: true }, ...COMPLETED })
  const passed = app.pass(1)
  await until('the wake', () => world.sends === 1)
  assert.throws(() => app.handOver(), /One more message is on its way to you\./)
  assert.deepEqual(app.wakes, [{ news: 'wake', body: 'failed', state: 'sending' }])
  app.completeTurns()
  await passed
})

test('while the board cannot read the provider, it neither renews nor takes a handover', async (t) => {
  const app = await DispatcherApp.open(t, 'claudeAgent')
  const { world } = app
  const { t3db } = world.app
  const driverOf = t3db.driverOf.bind(t3db)
  t3db.driverOf = () => undefined
  assert.throws(() => app.handOver(), { code: 'unavailable' })
  assert.deepEqual([app.wakes, app.project.dispatcher!.hasHandedOver], [[], undefined])
  setContext(app, 132_400)
  world.create('Large')
  await world.deliver()
  assert.equal(lineBeforeRef(app.messages()[0]!), LAST_LINE)

  // One that handed over before.
  t3db.driverOf = () => null
  app.handOver()
  t3db.driverOf = () => undefined
  await app.pass(12)
  assert.deepEqual([app.wakes, app.project.dispatcher!.hasHandedOver], [[], true])
  t3db.driverOf = driverOf
  await app.pass(1)
  assert.deepEqual(app.wakes.map(({ news, body }) => [news, body]), [['clear', '/clear'], ['wake', 'no_successor']])
  assertQuietChat(world)
})

for (const driver of ['claudeAgent', null]) {
  const [name, wake] = driver ? ['renews itself', 'renewed'] : ['hands over and gets no successor', 'no_successor']
  test(`after a wake a dispatcher ${name}, and that turn completes: a failure after it is a new one`, async (t) => {
    const app = await DispatcherApp.open(t, driver)
    const { world } = app
    app.addTurn('failed')
    await app.passFailing(20)
    assert.equal(app.wakeCount, 2)
    app.addTurn('running', { endedAt: null })
    app.handOver()
    app.t3.setTurn(DISPATCHER, { status: 'completed', endedAt: world.now(1) })
    // The command and the message go out before the next check, and both turns fail.
    app.failTurns(MINUTE)
    await world.deliver()
    await app.passFailing(driver ? 1 : 10)
    assert.equal(app.wakes.at(-1)!.body, wake)
    assert.equal(app.wakeCount, 0)
    await app.passFailing(12)
    assert.deepEqual([app.wakes.at(-1), app.wakeCount], [{ news: 'wake', body: 'failed', state: 'sent' }, 1])
    assertQuietChat(world)
  })
}

/* A renewal that cannot go out. */

const OFFLINE = 'This Mac has no internet connection. The board sends the message when it is back.'
const PROBLEMS: Record<string, { begin(app: DispatcherApp): void; end(app: DispatcherApp): void; shown: [string | null, string | RegExp | null] }> = {
  'the thread waits for an answer of the user': {
    begin: (app) => app.t3.setPending(DISPATCHER, true),
    end: (app) => app.t3.setPending(DISPATCHER, false),
    shown: ['thread_input', null],
  },
  't3 fails': {
    begin: (app) => app.t3.behave({ show: { fail: 'before' }, ...COMPLETED }),
    end: (app) => app.completeTurns(),
    shown: [null, /fake show failed before the effect/],
  },
  'the Mac is offline': {
    begin: (app) => void (app.world.isOnline = false),
    end: (app) => void (app.world.isOnline = true),
    shown: [null, OFFLINE],
  },
}

for (const [name, { begin, end, shown }] of Object.entries(PROBLEMS)) {
  test(`${name}: all that waits for the renewal shows this reason, and a retry goes out at once`, async (t) => {
    const app = await DispatcherApp.open(t, 'claudeAgent')
    const { world } = app
    begin(app)
    app.handOver()
    const key = world.create('Waits')
    const question = Number(app.answeredQuestion(DISPATCHER, 'Which color?').slice(2))
    await app.pass(1)
    const check = ({ state, reason, error }: { state: string; reason: string | null; error: string | null }) => {
      assert.deepEqual([state, reason], ['pending', shown[0]])
      if (shown[1] instanceof RegExp) assert.match(error!, shown[1])
      else assert.equal(error, shown[1])
    }
    check(app.delivery(key))
    check(deliveryOfQuestion(world.app, question)!)
    end(app)
    const retried = retryDelivery(world.app, HUMAN, app.delivery(key).id)
    assert.deepEqual([retried.state, retried.reason, retried.error], ['pending', null, null])
    await world.deliver()
    assert.equal(app.messages().length, 4)
    assert.match(app.messages()[0]!, RENEW_COMMANDS.claudeAgent)
    assert.ok(isWakeText(app.messages()[1]!))
    assert.deepEqual([app.delivery(key).state, app.delivery(key).error], ['sent', null])
    assertQuietChat(world)
  })
}

test('for a sub-project, also with an archived chat', async (t: TestContext) => {
  for (const isArchived of [false, true]) {
    await t.test(isArchived ? 'archived' : 'live', async (t) => {
      const a = await AreaApp.open(t, [null, 'Web'])
      a.addDispatcher(null)
      a.addDispatcher('Web')
      a.t3.agents.setTask('web-d', TASK)
      a.t3.agents.setDriver('web-d', 'claudeAgent')
      if (isArchived) a.end('web')
      assert.equal(renewOrHandOver(a.app, agentIn('web-d'), projectById(a.app, DEMO)).instructions, RENEW_TEXT)
      const inWeb = a.create('Web')
      const inMain = a.create(null)
      await a.deliver()
      const [command, first, ticket] = a.t3.messages('web-d')
      assert.match(command!, RENEW_COMMANDS.claudeAgent)
      assert.match(first!, /^You are the dispatcher of Demo \/ Web\. Your context was large/)
      assert.match(ticket!, new RegExp(`- ${inWeb} `))
      assert.deepEqual(a.got['main-d'], [`+${inMain}`])
      assertQuietChat(a.world, ['main', 'web'])
    })
  }
})

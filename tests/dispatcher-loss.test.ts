import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { DISPATCHER, DispatcherApp, dispatcherBoard, note, readDispatcher, replaceDispatcher } from './dispatcher-app.ts'
import { minutesAgo } from './fake-agents.ts'
import { type Board, CHAT, waitFor } from './harness.ts'
import { MINUTE, until } from './schedule-app.ts'

/** A dispatcher that does not work any more. The board keeps its messages, and the chat gets one message. */

const withoutRef = (message: string) => message.replace(/kb-[0-9a-f]{12}$/, 'REF')

interface LossCase {
  first: string
  step: string
  begin(app: DispatcherApp): void
  end(app: DispatcherApp): void
  /** Until the board shows the loss, and then until the chat hears of it. */
  minutes: [number, number]
}

const CASES: Record<'gone' | 'failed' | 'stalled', LossCase> = {
  gone: {
    first: 'The dispatcher of Demo is archived or deleted.',
    step: 'Start a new dispatcher now, as the skill `orchestrator` says. It registers with `kanban dispatcher register --replace`.',
    begin: (app) => app.archive(),
    end: (app) => app.archive(DISPATCHER, false),
    minutes: [1, 9],
  },
  failed: {
    first: 'The dispatcher of Demo failed, and nothing started for 10 min.',
    step: 'Run `kanban dispatcher send "Continue your work."` once. If the dispatcher fails again, start a new one as the skill `orchestrator` says.',
    begin: (app) => app.addTurn('failed'),
    end: (app) => app.addTurn('completed'),
    minutes: [10, 0],
  },
  stalled: {
    first: 'The dispatcher of Demo shows no activity for 20 min.',
    step: 'Read the end of its thread. If it works, do nothing. If it hangs, stop its turn and run `kanban dispatcher send "Continue your work."`.',
    begin: (app) => {
      const time = app.world.now()
      app.t3.agents.addRun(DISPATCHER, { status: 'running', requestedAt: time, startedAt: time })
      app.t3.agents.addItem(DISPATCHER, { at: time })
    },
    end: (app) => void app.t3.agents.addItem(DISPATCHER, { at: app.world.now() }),
    minutes: [20, 0],
  },
}

for (const [reason, { first, step, begin, end, minutes }] of Object.entries(CASES)) {
  test(`${reason}: the board keeps all messages, tells the chat once, and sends each one after the recovery`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    begin(app)
    await app.pass(minutes[0] - 1)
    assert.equal(app.loss, null)
    await app.pass(1)
    assert.equal(app.loss, reason)

    const ticket = world.create('Fix the login')
    const due = world.scheduled('Later')
    const question = app.answeredQuestion(CHAT, 'Which color?')
    const start = world.now()
    app.t3.agents.addRunning({ id: 'owner', parent: DISPATCHER, title: 'Owner: search' }, start)
    if (minutes[1] > 0) {
      await app.pass(minutes[1] - 1)
      assert.deepEqual(app.messages(CHAT), [])
      await app.pass(1)
    }
    await world.deliver()
    const [message, ...others] = app.messages(CHAT)
    assert.deepEqual(others, [])
    assert.equal(
      withoutRef(message!),
      `${first}
Thread: ${DISPATCHER}

The board keeps its messages. ${step}

\`kanban dispatcher remove\` sends the messages of the board to this chat again.

The kanban board sent this message once for this loss. The user did not write it.
End the turn with one short sentence.
Reference: REF`,
    )
    await app.pass(25)
    assert.equal(app.messages(CHAT).length, 1)
    assert.deepEqual(app.messages(), [])
    for (const key of [ticket, due]) {
      assert.deepEqual({ ...app.delivery(key), id: 0 }, { id: 0, state: 'pending', reason: 'no_dispatcher', error: null })
    }

    end(app)
    await app.pass(2)
    assert.equal(app.loss, null)
    const all = app.messages().join('\n')
    assert.equal(app.messages().length, 4, all)
    for (const part of [`- ${ticket} Fix the login`, `- ${due} Later`, `question ${question} on`, '- "Owner: search" shows no activity for ']) {
      assert.equal(all.split(part).length, 2, part)
    }
    assert.equal(app.messages(CHAT).length, 1)
    // Only the one of the question, which the answer closed.
    assert.deepEqual(world.notifications().map(({ isRead }) => isRead), [true])
  })
}

test('a dispatcher that is replaced within the time causes no message, and the next one gets what waits', async (t) => {
  const app = await DispatcherApp.open(t)
  app.archive()
  await app.pass(1)
  const key = app.world.create('Waits')
  app.note('For the next one')
  await app.pass(8)
  app.register('second')
  await app.pass(20)
  assert.equal(app.loss, null)
  assert.deepEqual(app.messages(CHAT), [])
  assert.deepEqual(app.messages(), [])
  const texts = app.messages('second')
  assert.equal(texts.length, 2)
  assert.ok(texts.some((text) => text.includes(key)) && texts.some((text) => text.includes('For the next one')))
})

test('remove during a loss: each message goes once to the chat, and the waiting loss message is cancelled', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.archive()
  await app.pass(12)
  const states = () =>
    app.world.app.db.all<{ news: string; state: string }>('SELECT news, state FROM messages ORDER BY id').map((row) => ({ ...row }))
  assert.deepEqual(states(), [{ news: 'loss', state: 'pending' }])
  assert.deepEqual(app.messages(CHAT), [])
  const key = app.world.create('Waits')
  app.remove()
  app.world.isOnline = true
  await app.pass(3)
  assert.deepEqual(states(), [{ news: 'loss', state: 'cancelled' }, { news: 'tickets', state: 'sent' }])
  assert.equal(app.messages(CHAT).length, 1)
  assert.match(app.messages(CHAT)[0]!, new RegExp(`- ${key} Waits`))
})

test('offline, the loss message waits, and a loss that ends before the send tells nothing', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.archive()
  await app.pass(15)
  assert.deepEqual(app.messages(CHAT), [])
  app.archive(DISPATCHER, false)
  await app.pass(1)
  app.world.isOnline = true
  await app.pass(15)
  assert.deepEqual(app.messages(CHAT), [])

  app.world.isOnline = false
  app.archive()
  await app.pass(12)
  app.world.isOnline = true
  await app.pass(1)
  assert.equal(app.messages(CHAT).length, 1)
  assert.deepEqual(app.world.notifications(), [])
})

test('a note starts a failed dispatcher, also next to an urgent ticket, and a failure between two checks is a new loss', async (t) => {
  const app = await DispatcherApp.open(t)
  app.addTurn('failed')
  await app.pass(10)
  assert.equal(app.messages(CHAT).length, 1)
  const key = app.world.create('Now', { priority: 'urgent' })
  await app.world.deliver()
  // The turn of the note fails too.
  app.t3.behave({ turn: { status: 'failed', endedAt: app.world.now() } })
  app.note('Continue your work.')
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
  await app.pass(9)
  assert.equal(app.messages(CHAT).length, 1)
  await app.pass(2)
  assert.equal(app.messages(CHAT).length, 2)
  assert.equal(app.loss, 'failed')

  app.t3.behave({ turn: { status: 'completed' } })
  app.note('Continue your work.')
  await app.world.deliver()
  await app.pass(2)
  assert.equal(app.loss, null)
  assert.equal(app.messages().length, 3)
  assert.match(app.messages()[2]!, new RegExp(`^Urgent: ${key}\\.`))
  assert.equal(app.messages(CHAT).length, 2)
})

test('a loss message that waits tells that the dispatcher is now archived too', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.addTurn('failed')
  await app.pass(10)
  assert.equal(app.loss, 'failed')
  app.archive()
  app.world.isOnline = true
  // Only the outbox runs, before the next check of the watch.
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.equal(app.loss, 'gone')
  assert.match(app.messages(CHAT)[0]!, /^The dispatcher of Demo is archived or deleted\.\n/)
  await app.pass(20)
  assert.equal(app.messages(CHAT).length, 1)
})

test('a loss message that waits is dropped if the dispatcher ran again and failed again', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.addTurn('failed')
  await app.pass(10)
  app.t3.behave({ turn: { status: 'failed', endedAt: app.world.now() } })
  app.note('Continue your work.')
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
  app.world.isOnline = true
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.deepEqual(app.messages(CHAT), [])
  assert.equal(app.loss, 'failed')
  // Its end is one minute ago.
  await app.pass(8)
  assert.deepEqual(app.messages(CHAT), [])
  await app.pass(20)
  assert.equal(app.messages(CHAT).length, 1)
  assert.match(app.messages(CHAT)[0]!, /^The dispatcher of Demo failed, and nothing started for 10 min\.\n/)
})

test('a loss message waits while the end of another failed run is not known', async (t) => {
  const app = await DispatcherApp.open(t)
  app.world.isOnline = false
  app.addTurn('failed')
  await app.pass(10)
  const end = app.world.now()
  app.addTurn('failed')
  const setEnd = (at: string | null) =>
    app.t3.agents.run('UPDATE orchestration_v2_projection_runs SET completed_at = ? WHERE thread_id = ? AND ordinal = 2', at, DISPATCHER)
  setEnd(null)
  app.world.isOnline = true
  const lossStates = () =>
    app.world.app.db.all<{ state: string }>("SELECT state FROM messages WHERE news = 'loss' ORDER BY id").map(({ state }) => state)
  // First only the outbox, then also the watch.
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.deepEqual(lossStates(), ['pending'])
  await app.pass(3)
  assert.deepEqual(lossStates(), ['pending'])
  assert.deepEqual(app.messages(CHAT), [])

  setEnd(end)
  await app.pass(2)
  assert.deepEqual(lossStates(), ['cancelled'])
  assert.deepEqual(app.messages(CHAT), [])
  await app.pass(10)
  assert.deepEqual(lossStates(), ['cancelled', 'sent'])
  assert.equal(app.messages(CHAT).length, 1)
})

test('a dispatcher that starts a new run while the watch reads is not lost', async (t) => {
  const app = await DispatcherApp.open(t)
  CASES.stalled.begin(app)
  await app.pass(19)
  const { t3db } = app.world.app
  const readAgents = t3db.readAgents.bind(t3db)
  t3db.readAgents = (...args) => {
    const agents = readAgents(...args)
    app.t3.agents.run("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?", app.world.now())
    app.t3.agents.addRun(DISPATCHER, { status: 'running', requestedAt: app.world.now(), startedAt: app.world.now() })
    return agents
  }
  await app.pass(1)
  assert.equal(app.loss, null)
  t3db.readAgents = readAgents
  await app.pass(2)
  assert.equal(app.loss, null)
})

test('an answer to an earlier dispatcher of a hidden project goes to the present one, and one to its chat to the chat', async (t) => {
  const app = await DispatcherApp.open(t)
  app.register('second')
  app.world.app.db.run('UPDATE projects SET hidden = 1')
  app.answeredQuestion(DISPATCHER, 'Which color?')
  app.answeredQuestion(CHAT, 'Which size?')
  await app.world.deliver()
  assert.equal(app.messages('second').length, 1)
  assert.match(app.messages('second')[0]!, /Which color\?/)
  assert.equal(app.messages(CHAT).length, 1)
  assert.deepEqual(app.messages(), [])
})

test('an answer to the former dispatcher of a hidden project without a dispatcher goes to it, not to the hidden chat', async (t) => {
  const app = await DispatcherApp.open(t)
  app.remove()
  app.world.app.db.run('UPDATE projects SET hidden = 1')
  app.answeredQuestion(DISPATCHER, 'Which color?')
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
  assert.match(app.messages()[0]!, /Which color\?/)
  assert.deepEqual(app.messages(CHAT), [])
})

for (const attempts of [0, 4]) {
  test(`archived and replaced during send ${attempts + 1} that T3 Code rejects: the next one gets it, and the send does not count`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { db } = app.world.app
    app.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
    const key = app.world.create('Moves on')
    db.run('UPDATE messages SET attempts = ?', attempts)
    const delivered = app.world.deliver()
    await until('a send', () => app.world.sends === 1)
    app.t3.behave({ turn: { status: 'completed' } })
    app.archive()
    app.register('second')
    await delivered
    await app.world.deliver()
    assert.deepEqual({ ...db.get<object>('SELECT state, attempts, failures, error FROM messages') }, {
      state: 'sent', attempts: attempts + 1, failures: 0, error: null,
    })
    assert.equal(app.messages('second').length, 1)
    assert.match(app.messages('second')[0]!, new RegExp(`- ${key} Moves on`))
    assert.deepEqual([app.messages(), app.messages(CHAT), app.world.notifications()], [[], [], []])
  })
}

test('a failed dispatcher that is then archived is still the same loss', async (t) => {
  const app = await DispatcherApp.open(t)
  app.addTurn('failed')
  await app.pass(10)
  app.archive()
  await app.pass(30)
  assert.equal(app.loss, 'gone')
  assert.equal(app.messages(CHAT).length, 1)
})

test('an unclear loss message of a replaced dispatcher does not stop the one about the next', async (t) => {
  const app = await DispatcherApp.open(t)
  app.t3.behave({ send: { fail: 'before' }, turn: { status: 'completed' } })
  app.archive()
  await app.pass(11)
  assert.ok(app.world.sends > 0)
  assert.deepEqual(app.messages(CHAT), [])
  app.register('second')
  app.archive('second')
  app.t3.behave({ turn: { status: 'completed' } })
  await app.pass(14)
  const messages = app.messages(CHAT)
  assert.equal(messages.length, 1)
  assert.match(messages[0]!, /^The dispatcher of Demo is archived or deleted\.\nThread: second\n/)
})

for (const kind of ['ticket', 'due ticket']) {
  test(`archived during the last send of a ${kind}: no failure, and the next dispatcher gets it`, async (t) => {
    const app = await DispatcherApp.open(t)
    const { world } = app
    const { db } = world.app
    app.t3.behave({ send: { beforeMs: 1000, fail: 'before' } })
    const key = kind === 'ticket' ? world.create('Last') : world.scheduled('Last')
    if (kind === 'ticket') db.run('UPDATE messages SET attempts = 4')
    else {
      // The first message about this start would be the fifth one.
      db.run(`CREATE TEMP TRIGGER fifth AFTER INSERT ON starts BEGIN UPDATE starts SET sends = 4 WHERE ticket_id = new.ticket_id; END`)
    }
    const passed = app.pass(kind === 'ticket' ? 0 : 1)
    if (kind === 'ticket') void world.deliver()
    await until('a send', () => world.sends === 1)
    app.archive()
    await passed
    await world.deliver()
    assert.deepEqual({ ...app.delivery(key), id: 0 }, { id: 0, state: 'pending', reason: 'no_dispatcher', error: null })
    assert.equal(db.get<{ attempts: number }>('SELECT attempts FROM messages')!.attempts, kind === 'ticket' ? 4 : 0)
    if (kind !== 'ticket') assert.equal(db.get<{ sends: number }>('SELECT sends FROM starts')!.sends, 4)
    app.t3.behave({ turn: { status: 'completed' } })
    app.register('second')
    await world.deliver()
    assert.equal(app.messages('second').length, 1)
    assert.deepEqual([app.messages(), app.messages(CHAT)], [[], []])
    assert.deepEqual(world.notifications(), [])
  })
}

test('a due ticket starts a new chat only if the chat and the dispatcher are gone', async (t) => {
  const app = await DispatcherApp.open(t)
  const { world } = app
  app.archive(CHAT)
  const first = world.scheduled('First')
  await app.pass(2)
  assert.equal(world.starts, 0)
  assert.match(app.messages()[0]!, new RegExp(`- ${first} First`))
  world.claim(first)

  app.archive(CHAT, false)
  app.archive()
  const second = world.scheduled('Second')
  await app.pass(3)
  assert.equal(world.starts, 0)
  assert.equal(app.delivery(second).reason, 'no_dispatcher')

  app.t3.allowStart()
  app.archive(CHAT)
  await app.pass(3)
  assert.equal(world.starts, 1)
  assert.notEqual(world.chat(), CHAT)
  assert.equal(app.project.dispatcher, null)
  const [, message] = app.messages(world.chat()!)
  assert.match(message!, new RegExp(`- ${second} Second`))
})

test('a buffer never stalls, a dispatcher that hangs is a loss, and its lost task goes to itself', async (t) => {
  const app = await DispatcherApp.open(t)
  const { agents } = app.t3
  const buffer = `buffer-of-${DISPATCHER}`
  const time = app.world.now()
  agents.addRun(buffer, { status: 'running', requestedAt: time, startedAt: time })
  await app.pass(30)
  const lost = agents.addRun(DISPATCHER, { status: 'running', requestedAt: app.world.now(), startedAt: app.world.now() })
  agents.endRun(lost, app.world.now(), { tasks: ['build'] })
  app.world.advance(1000)
  agents.setTasks(DISPATCHER, [], app.world.now())
  await app.pass(8)
  assert.equal(app.loss, null)
  const [message, ...others] = app.messages()
  assert.deepEqual(others, [])
  assert.match(
    message!,
    /^Agents without activity:\n- You ended your turn to wait for a background task\. The task is gone for 5 min\. Start it again if you still need it\.\n\n/,
  )
  assert.deepEqual(app.messages(CHAT), [])
})

test('a stall of an agent that became the dispatcher is dropped', async (t) => {
  const app = await DispatcherApp.open(t)
  app.t3.setPending(DISPATCHER, true)
  app.t3.agents.add({ id: 'buffer-of-second', parent: CHAT })
  app.t3.addAgentThread({ id: 'second', parent: 'buffer-of-second', projectId: 'project-demo' })
  const time = app.world.now()
  for (const id of ['second', 'buffer-of-second']) app.t3.agents.addRun(id, { status: 'running', requestedAt: time, startedAt: time })
  await app.pass(21)
  assert.equal(app.world.app.db.all('SELECT 1 FROM agent_stalls').length, 2)
  app.register('second')
  await app.world.deliver()
  assert.equal(app.world.app.db.all('SELECT 1 FROM agent_stalls').length, 0)
  assert.deepEqual([app.messages('second'), app.messages(CHAT)], [[], []])
  await app.pass(1)
  assert.equal(app.loss, 'stalled')
})

/* On a real server with short times. */

const SHORT = { agentCheckMs: 100, agentQuietMs: 500, agentStartMs: 500, dispatcherLostMs: 1000 }

const lostWith = (board: Board, reason: string | null) =>
  waitFor(`the loss ${reason}`, async () => ((await readDispatcher(board)).project.dispatcher!.lost?.reason ?? null) === reason)

const BEGIN: Record<string, (board: Board) => void> = {
  archived: (board) => board.t3.endThread(DISPATCHER, 'archived_at'),
  deleted: (board) => board.t3.endThread(DISPATCHER, 'deleted_at'),
  failed: (board) => board.t3.addTurn(DISPATCHER, { status: 'failed' }),
  stalled: (board) => {
    board.t3.agents.addRun(DISPATCHER, { status: 'running', startedAt: minutesAgo(23) })
    board.t3.agents.addItem(DISPATCHER, { at: minutesAgo(23) })
  },
}

async function lostBoard(t: TestContext, begin: string, timing = SHORT): Promise<Board> {
  const board = await dispatcherBoard(t, timing)
  BEGIN[begin]!(board)
  await lostWith(board, begin === 'archived' || begin === 'deleted' ? 'gone' : begin)
  return board
}

for (const begin of Object.keys(BEGIN)) {
  test(`${begin}, on a real server: one message to the chat, also after a crash, and a ticket waits`, async (t) => {
    const board = await lostBoard(t, begin)
    const { key } = await board.createTicket('Waits')
    await board.ticketDelivery(key, 'waits', ({ reason }) => reason === 'no_dispatcher')
    await board.messages(1)
    await board.kill()
    await board.start()
    await sleep(2500)
    await board.messages(1)
    await board.messages(0, DISPATCHER)
    await replaceDispatcher(board, 'second')
    await board.ticketState(key, 'sent')
    // An earlier dispatcher that hangs is an agent as all others.
    const messages = await board.messages(begin === 'stalled' ? 2 : 1, 'second')
    assert.equal(messages.filter((message) => message.includes(`- ${key} Waits`)).length, 1)
    assert.equal(messages.filter((message) => message.includes('- "Dispatcher" shows no activity')).length, messages.length - 1)
    await board.messages(1)
    assert.deepEqual(await board.notifications(), [])
  })
}

test('SIGKILL between the save of a loss and its message: one message', async (t) => {
  const board = await lostBoard(t, 'archived', { ...SHORT, dispatcherLostMs: 3000 })
  await board.kill()
  assert.deepEqual(board.t3.messages(CHAT), [])
  await board.start()
  await board.messages(1)
  await sleep(3500)
  await board.messages(1)
})

for (const [moment, behavior] of Object.entries({
  'before the loss message arrives': { beforeMs: 1200 },
  'after the loss message arrived': { afterMs: 1200 },
})) {
  test(`SIGKILL ${moment}: one message`, async (t) => {
    const board = await dispatcherBoard(t, SHORT)
    board.t3.behave({ send: behavior, turn: { status: 'completed' } })
    BEGIN.archived!(board)
    await waitFor('send', () => board.t3.calls('send').length === 1)
    if ('afterMs' in behavior) await waitFor('message', () => board.t3.messages(CHAT).length === 1)
    await board.kill()
    board.t3.behave({ turn: { status: 'completed' } })
    await board.start()
    await waitFor('sent', () => board.row<{ state: string }>('SELECT state FROM messages').state === 'sent')
    await sleep(2500)
    await board.messages(1)
  })
}

test('a note wakes a failed dispatcher on a real server, and what waited goes out once', async (t) => {
  const board = await lostBoard(t, 'failed')
  const { key } = await board.createTicket('Waits')
  await note(board, 'Continue your work.')
  await board.ticketState(key, 'sent')
  await lostWith(board, null)
  const messages = await board.messages(2, DISPATCHER)
  assert.match(messages[0]!, /\n\nContinue your work\.\n\n/)
  assert.match(messages[1]!, new RegExp(`- ${key} Waits`))
})

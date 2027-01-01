import assert from 'node:assert/strict'
import { readdirSync, renameSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { createAgentWatch, listAgents } from '../src/server/agents.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { stallMessage } from '../src/server/messages.ts'
import { saveOrchestrator } from '../src/server/orchestrator.ts'
import { projectById } from '../src/server/projects.ts'
import { newWatchState, type StallRow } from '../src/server/stalls.ts'
import type { FakeAgents } from './fake-agents.ts'
import { CHAT, DEMO, temporaryFolder } from './harness.ts'
import { HOUR, MINUTE, ScheduleApp } from './schedule-app.ts'

/** The watch and the outbox with a given clock. The first check was now. */
class WatchApp {
  readonly world: ScheduleApp
  readonly agents: FakeAgents
  readonly check: (ms?: number) => void

  private constructor(world: ScheduleApp) {
    this.world = world
    this.agents = world.t3.agents
    let watch = createAgentWatch(world.app)
    this.check = (ms = 0) => {
      world.advance(ms)
      watch.check(new Date())
    }
    this.restart = () => {
      world.app.agentWatch = newWatchState()
      watch = createAgentWatch(world.app)
    }
    this.check()
  }

  readonly restart: () => void

  static async open(t: TestContext): Promise<WatchApp> {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    return new WatchApp(world)
  }

  /** One check each minute, as if the Mac is awake. */
  pass(minutes: number): void {
    for (let minute = 0; minute < minutes; minute++) this.check(MINUTE)
  }

  /** The chat has an open request, so that all messages wait. */
  async hold(): Promise<void> {
    this.world.t3.setPending(CHAT, true)
    await this.world.deliver()
  }

  async release(): Promise<void> {
    this.world.t3.setPending(CHAT, false)
    this.world.advance(MINUTE)
    await this.world.deliver()
  }

  stalls(): Pick<StallRow, 'message_id' | 'thread_id' | 'kind' | 'since'>[] {
    return this.world.app.db
      .all<StallRow>('SELECT message_id, thread_id, kind, since FROM agent_stalls ORDER BY id')
      .map((row) => ({ ...row }))
  }

  /** Of the messages with stalls. */
  states(): string[] {
    return this.world.app.db
      .all<{ state: string }>("SELECT state FROM messages WHERE news = 'stalls' ORDER BY id")
      .map(({ state }) => state)
  }

  messages(): string[] {
    return this.world.t3.messages(CHAT)
  }

  logs(event: string): number {
    return this.world.logs.filter((log) => log.event === event).length
  }
}

test('one stall gives one message, and a new one after new activity', async (t) => {
  const app = await WatchApp.open(t)
  const start = app.world.now()
  app.agents.addRunning({ id: 'agent', parent: CHAT, title: 'Fix the login' }, start)
  app.pass(19)
  assert.deepEqual(app.stalls(), [])
  app.pass(1)
  assert.deepEqual(app.stalls(), [{ message_id: 1, thread_id: 'agent', kind: 'quiet', since: start }])
  await app.world.deliver()
  app.pass(30)
  assert.equal(app.stalls().length, 1)

  const later = app.world.now()
  const item = app.agents.addItem('agent', { at: later })
  app.pass(20)
  assert.deepEqual(app.stalls().map(({ message_id, since }) => [message_id, since]), [[1, start], [2, later]])
  await app.world.deliver()
  assert.equal(app.messages().length, 2)
  assert.match(app.messages()[0]!, /^- "Fix the login" shows no activity for 20 min\. Thread: agent$/m)

  // The last activity goes back, as after an agent below it was archived.
  app.agents.run('DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?', item)
  app.pass(30)
  assert.equal(app.stalls().length, 2)
  app.restart()
  app.pass(40)
  await app.world.deliver()
  assert.equal(app.messages().length, 2)
  assert.deepEqual(app.world.notifications(), [])
})

test('two agents share a message, and a sent stall never joins the next one', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'owner', parent: CHAT, title: 'Owner: search' }, app.world.now())
  app.agents.addRunning({ id: 'tests', parent: 'owner', title: 'Tests for search' }, app.world.now())
  app.pass(20)
  assert.deepEqual(app.stalls().map(({ message_id: id }) => id), [1, 1])
  await app.world.deliver()
  const [message] = app.messages()
  assert.match(message!, /^- "Owner: search" shows no activity for 20 min\. Thread: owner$/m)
  assert.match(message!, /^- "Tests for search" \(started by "Owner: search"\) shows no activity for 20 min\. Thread: tests$/m)
})

test('the text of each kind of stall', () => {
  const since = '2030-01-04T12:00:00.000Z'
  const stall = (kind: StallRow['kind'], title: string, thread: string, minutes: number, parent: string | null = null) => ({
    id: 1,
    message_id: 1,
    thread_id: thread,
    run_id: 'run',
    chat_id: CHAT,
    title,
    parent_title: parent,
    kind,
    since: new Date(Date.parse(since) - minutes * MINUTE).toISOString(),
  })
  const stalls = [
    stall('start', 'Fix the login', 'a', 12),
    stall('quiet', 'Owner: search', 'b', 23.9),
    stall('quiet', 'Tests for search', 'c', 25, 'Owner: search'),
    stall('lost', 'Owner: export', 'd', 6),
  ]
  assert.equal(
    stallMessage('kanban', stalls, Date.parse(since), 'kb-1'),
    `Agents without activity:
- "Fix the login" did not start for 12 min. Thread: a
- "Owner: search" shows no activity for 23 min. Thread: b
- "Tests for search" (started by "Owner: search") shows no activity for 25 min. Thread: c
- "Owner: export" ended its turn to wait for a background task. The task is gone for 6 min, and nothing woke the agent. Thread: d

Look at each one with \`kanban agents\` and read its thread. If it hangs, cancel it and start it again, or tell the agent that started it. If it lost its background task, send it a message to continue. If it works or has finished, do nothing. The board sends one message for each stall.

The kanban board sent this message. The user did not write it.
Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.
Reference: kb-1`,
  )
})

test('after a sleep of 8 hours nothing is a stall, and 20 minutes later only the quiet agents are', async (t) => {
  const app = await WatchApp.open(t)
  const start = app.world.now()
  app.agents.addRunning({ id: 'quiet', parent: CHAT }, start)
  app.agents.addRunning({ id: 'busy', parent: CHAT }, start)
  const lost = app.agents.addRunning({ id: 'lost', parent: CHAT }, start)
  app.agents.endRun(lost, start, { tasks: ['build'] })
  app.world.advance(1000)
  app.agents.setTasks('lost', [], app.world.now())
  app.pass(3)
  app.check(8 * HOUR)
  assert.deepEqual(app.stalls(), [])
  app.pass(4)
  assert.deepEqual(app.stalls(), [])
  app.pass(1)
  assert.deepEqual(app.stalls().map(({ kind }) => kind), ['lost'])
  app.agents.addItem('busy', { at: app.world.now() })
  app.pass(14)
  assert.equal(app.stalls().length, 1)
  app.pass(1)
  assert.deepEqual(app.stalls().slice(1), [{ message_id: 1, thread_id: 'quiet', kind: 'quiet', since: start }])
  // Three missed checks are no sleep.
  app.check(3 * MINUTE)
  assert.equal(app.stalls().length, 2)
})

test('a message that waits during a sleep of the Mac waits for the next check, which cancels it', async (t) => {
  for (const [name, ms] of [['a sleep', 8 * HOUR], ['a clock that jumped back', -HOUR]] as const) {
    await t.test(name, async (t) => {
      const app = await WatchApp.open(t)
      app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now(-2 * HOUR))
      app.pass(20)
      assert.deepEqual(app.states(), ['pending'])
      app.world.app.db.run('UPDATE messages SET next_try_at = ?', app.world.now(Math.min(ms, 0)))
      app.world.advance(ms)
      await app.world.deliver()
      assert.deepEqual([app.states(), app.stalls().length, app.world.sends], [['pending'], 1, 0])
      app.check()
      app.world.advance(MINUTE)
      await app.world.deliver()
      assert.deepEqual([app.states(), app.stalls(), app.world.sends], [['cancelled'], [], 0])
      app.pass(20)
      await app.world.deliver()
      assert.equal(app.messages().length, 1)
    })
  }
})

test('a chat that is not in the T3 database gets no message until it is there', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.pass(20)
  const rename = (from: string, to: string) =>
    app.agents.run('UPDATE orchestration_v2_projection_threads SET thread_id = ? WHERE thread_id = ?', to, from)
  rename(CHAT, 'away')
  await app.world.deliver()
  assert.deepEqual([app.states(), app.stalls().length, app.world.sends], [['pending'], 1, 0])
  rename('away', CHAT)
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
})

test('a check reads the state of the chat once: unknown waits, and gone cancels', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.pass(20)
  const answers = [null, 'gone', null, 'gone'] as const
  let reads = 0
  app.world.app.t3db.chatState = () => answers[reads++ % answers.length]!
  await app.world.deliver()
  assert.deepEqual([app.states(), app.stalls().length, app.world.sends, reads], [['pending'], 1, 0, 1])
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.deepEqual([app.states(), app.stalls(), app.world.sends, reads], [['cancelled'], [], 0, 2])
})

/** What ends a stall of the agent while its message waits. */
const ENDS: Record<string, (app: WatchApp, run: string) => void> = {
  activity: ({ agents, world }) => agents.addItem('agent', { at: world.now() }),
  'open work': ({ agents, world }) =>
    agents.addItem('agent', { type: 'command_execution', status: 'running', at: new Date(Date.now() - HOUR).toISOString() }) &&
    world.now(),
  'open work below': ({ agents }) => {
    agents.add({ id: 'below', parent: 'agent' })
    agents.addItem('below', { type: 'dynamic_tool', status: 'running', at: new Date(Date.now() - HOUR).toISOString() })
  },
  request: ({ agents }) => agents.addRequest('agent'),
  limit: ({ agents, world }, run) => agents.setLimit('agent', run, world.now(HOUR)),
  'the run ended without a new item': ({ agents, world }, run) => agents.endRun(run, world.now()),
  'a new run': ({ agents, world }, run) => {
    agents.endRun(run, world.now(), { status: 'interrupted' })
    agents.addRun('agent', { status: 'running', startedAt: world.now() })
  },
  'the agent is archived': ({ world }) => world.t3.endThread('agent', 'archived_at'),
  'another chat': ({ world }) => {
    world.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
    world.app.db.tx(() => saveOrchestrator(world.app, DEMO, 'second'))
  },
  'the project is gone': ({ world }) => world.app.db.run('UPDATE projects SET hidden = 1'),
}

test('a stall that ended before the send gives no message', async (t) => {
  for (const [name, end] of Object.entries(ENDS)) {
    await t.test(name, async (t) => {
      const app = await WatchApp.open(t)
      const run = app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
      app.pass(20)
      await app.hold()
      assert.deepEqual(app.states(), ['pending'])
      end(app, run)
      await app.release()
      app.check()
      await app.world.deliver()
      assert.deepEqual([app.states(), app.stalls(), app.world.sends], [['cancelled'], [], 0])
    })
  }
})

test('a stall of a chat that is settled or archived waits, and goes out once after the reopen', async (t) => {
  const ends: Record<string, (app: WatchApp, isEnded: boolean) => void> = {
    settled: ({ world }, isEnded) => world.t3.settle(CHAT, isEnded),
    archived: ({ world }, isEnded) => world.t3.endThread(CHAT, 'archived_at', isEnded),
  }
  for (const [name, end] of Object.entries(ends)) {
    await t.test(name, async (t) => {
      const app = await WatchApp.open(t)
      app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
      app.pass(20)
      await app.hold()
      end(app, true)
      await app.release()
      app.pass(5)
      await app.world.deliver()
      assert.deepEqual([app.states(), app.stalls().length, app.world.sends], [['pending'], 1, 0])
      end(app, false)
      await app.world.deliver()
      app.pass(5)
      await app.world.deliver()
      assert.deepEqual([app.states(), app.messages().length], [['sent'], 1])
    })
  }
})

test('a settled chat gets no new stall until it is open again', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.world.t3.settle(CHAT)
  app.pass(30)
  assert.deepEqual(app.states(), [])
  app.world.t3.settle(CHAT, false)
  app.pass(1)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
})

test('only the stalls that are still there are in the message', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'works', parent: CHAT }, app.world.now())
  app.agents.addRunning({ id: 'hangs', parent: CHAT }, app.world.now())
  app.pass(20)
  await app.hold()
  app.agents.addItem('works', { at: app.world.now() })
  await app.release()
  assert.equal(app.messages().length, 1)
  assert.match(app.messages()[0]!, /"hangs"/)
  assert.doesNotMatch(app.messages()[0]!, /"works"/)
  assert.deepEqual(app.stalls().map(({ thread_id: id }) => id), ['hangs'])
})

/** An agent whose background task disappears one second after the end of its run. */
function loseTask(app: WatchApp, id = 'agent'): string {
  const run = app.agents.addRunning({ id, parent: CHAT, title: 'Owner: export' }, app.world.now())
  app.agents.endRun(run, app.world.now(), { tasks: ['build'] })
  app.world.advance(1000)
  app.agents.setTasks(id, [], app.world.now())
  return run
}

test('a lost background task: one message, and another one after a new run', async (t) => {
  const app = await WatchApp.open(t)
  loseTask(app)
  const lostAt = app.world.now()
  app.pass(4)
  assert.deepEqual(app.stalls(), [])
  app.pass(1)
  assert.deepEqual(app.stalls(), [{ message_id: 1, thread_id: 'agent', kind: 'lost', since: lostAt }])
  await app.world.deliver()
  app.pass(30)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
  assert.match(app.messages()[0]!, /^- "Owner: export" ended its turn .* gone for 5 min, and nothing woke the agent\. Thread: agent$/m)

  const second = app.agents.addRun('agent', { status: 'running', startedAt: app.world.now() })
  app.agents.endRun(second, app.world.now(), { tasks: ['test'] })
  app.world.advance(1000)
  app.agents.setTasks('agent', [], app.world.now())
  app.pass(5)
  await app.world.deliver()
  assert.equal(app.messages().length, 2)
})

test('a lost background task without a message', async (t) => {
  const reasons: Record<string, (app: WatchApp, run: string) => void> = {
    'a new run': ({ agents, world }) => agents.addRun('agent', { status: 'running', startedAt: world.now() }),
    'an active agent below': ({ agents, world }) => agents.addRunning({ id: 'below', parent: 'agent' }, world.now(-HOUR)),
    'an agent below with only a background task': ({ agents, world }) => {
      const run = agents.addRunning({ id: 'below', parent: 'agent' }, world.now(-HOUR))
      agents.endRun(run, world.now(-HOUR), { tasks: ['build'] })
    },
    'a request': ({ agents }) => agents.addRequest('agent'),
    'a limit': ({ agents, world }, run) => agents.setLimit('agent', run, world.now(24 * HOUR)),
    'a stop': ({ agents, world }) => agents.addItem('agent', { type: 'run_interrupt_request', at: world.now(-HOUR) }),
  }
  for (const [name, act] of Object.entries(reasons)) {
    await t.test(`${name} before the limit`, async (t) => {
      const app = await WatchApp.open(t)
      const run = loseTask(app)
      app.pass(4)
      act(app, run)
      app.pass(10)
      assert.deepEqual(app.stalls(), [])
    })
    await t.test(`${name} before the send`, async (t) => {
      const app = await WatchApp.open(t)
      const run = loseTask(app)
      app.pass(5)
      await app.hold()
      act(app, run)
      await app.release()
      assert.deepEqual([app.states(), app.stalls(), app.world.sends], [['cancelled'], [], 0])
    })
  }
})

test('a project that was hidden comes back: its lost task gives one message then', async (t) => {
  const app = await WatchApp.open(t)
  const hide = (hidden: number) => app.world.app.db.run('UPDATE projects SET hidden = ? WHERE id = ?', hidden, DEMO)
  loseTask(app)
  app.pass(5)
  await app.hold()
  hide(1)
  await app.release()
  app.pass(10)
  assert.deepEqual([app.states(), app.world.sends], [['cancelled'], 0])
  hide(0)
  app.pass(1)
  await app.world.deliver()
  app.pass(10)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
})

test('an archived chat gets no message, and its stalls are not saved again and again', async (t) => {
  const app = await WatchApp.open(t)
  app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.world.t3.endThread(CHAT, 'archived_at')
  app.pass(30)
  assert.deepEqual(app.states(), [])
  app.world.t3.endThread(CHAT, 'archived_at', false)
  app.pass(1)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
})

test('without the T3 database a message waits, and arrives when it is back', async (t) => {
  const app = await WatchApp.open(t)
  const file = app.world.t3.t3Database
  app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.pass(20)
  renameSync(file, `${file}.away`)
  await app.world.deliver()
  app.pass(2)
  await app.world.deliver()
  assert.deepEqual([app.states(), app.world.sends, app.logs('agents.off')], [['pending'], 0, 0])
  renameSync(`${file}.away`, file)
  app.world.advance(MINUTE)
  await app.world.deliver()
  assert.equal(app.messages().length, 1)
})

test('a message has at most 20 stalls', async (t) => {
  const app = await WatchApp.open(t)
  for (let index = 0; index < 21; index++) app.agents.addRunning({ id: `agent-${index}`, parent: CHAT }, app.world.now())
  app.pass(20)
  assert.deepEqual(app.stalls().map(({ message_id: id }) => id), [...Array<number>(20).fill(1), 2])
  await app.world.deliver()
  assert.deepEqual(app.messages().map((message) => message.match(/^- /gm)!.length), [20, 1])
})

test('old stalls are forgotten, except the one of the current run', async (t) => {
  const app = await WatchApp.open(t)
  const first = app.agents.addRunning({ id: 'agent', parent: CHAT }, app.world.now())
  app.agents.addRunning({ id: 'hangs', parent: CHAT }, app.world.now())
  app.pass(20)
  await app.world.deliver()
  app.agents.endRun(first, app.world.now())
  app.check(29 * 24 * HOUR)
  assert.equal(app.stalls().length, 2)
  app.check(2 * 24 * HOUR)
  assert.deepEqual(app.stalls().map(({ thread_id: id }) => id), ['hangs'])
  app.pass(30)
  assert.equal(app.stalls().length, 1)
})

test('the list: states, order and parents', async (t) => {
  const { agents, world } = await WatchApp.open(t)
  const ago = (minutes: number) => world.now(-minutes * MINUTE)
  const ended = (id: string, minutes: number, status = 'completed', tasks?: string[]) => {
    const run = agents.addRunning({ id, parent: CHAT }, ago(minutes + 1))
    agents.endRun(run, ago(minutes), { status, ...(tasks ? { tasks } : {}) })
    return run
  }
  const queued = (id: string, status: string, minutes: number) => {
    agents.add({ id, parent: CHAT })
    agents.addRun(id, { status, requestedAt: ago(minutes) })
  }
  ended('done', 3)
  ended('failed', 2, 'failed')
  ended('interrupted', 4, 'interrupted')
  ended('cancelled', 5, 'cancelled')
  ended('rolled-back', 6, 'rolled_back')
  ended('old', 25 * 60)
  ended('background', 20, 'completed', ['build'])
  ended('lost', 7, 'completed', ['build'])
  agents.setTasks('lost', [], ago(6.5))
  const limited = ended('limited', 21, 'failed')
  agents.setLimit('limited', limited, world.now(HOUR))
  agents.addRunning({ id: 'asks', parent: CHAT }, ago(22))
  agents.addRequest('asks')
  queued('queued', 'queued', 23)
  queued('preparing', 'preparing', 24)
  queued('waits', 'waiting', 25)
  const parent = agents.addRunning({ id: 'parent', parent: CHAT, title: `Owner\n${'x'.repeat(200)}` }, ago(31))
  agents.endRun(parent, ago(30))
  agents.addRunning({ id: 'child', parent: 'parent' }, ago(28))

  const { orchestrator, agents: list } = listAgents(world.app, projectById(world.app, DEMO), new Date(), true)
  assert.equal(orchestrator!.id, CHAT)
  assert.deepEqual(
    list.map(({ threadId, state, waitsFor, lostTask }) => [threadId, state, waitsFor, lostTask]),
    [
      ['background', 'waiting', 'background', false],
      ['limited', 'waiting', 'limit', false],
      ['asks', 'waiting', 'user', false],
      ['queued', 'starting', null, false],
      ['preparing', 'starting', null, false],
      ['waits', 'waiting', 'user', false],
      ['child', 'running', null, false],
      ['parent', 'waiting', 'agents', false],
      ['failed', 'failed', null, false],
      ['done', 'completed', null, false],
      ['interrupted', 'interrupted', null, false],
      ['cancelled', 'cancelled', null, false],
      ['rolled-back', 'rolled_back', null, false],
      ['lost', 'completed', null, true],
    ],
  )
  const { parent: above } = list.find(({ threadId }) => threadId === 'child')!
  assert.equal(above!.threadId, 'parent')
  assert.match(above!.title, /^Owner x{94}$/)
})

test('a database of version 4 keeps all messages, and none of them is about stalls', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 4))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const states = ['pending', 'sending', 'sent', 'failed', 'uncertain', 'cancelled']
  for (const [index, state] of states.flatMap((state) => [state, state]).entries()) {
    old.run(
      `INSERT INTO messages (project_id, kind, ref, state, is_start, attempts, next_try_at, created_at, updated_at)
       VALUES ('demo', 'board', ?, ?, ?, 2, '', '', '')`,
      `kb-${index}`,
      state,
      index % 2,
    )
  }
  const rows = (db: typeof old) => db.all<Record<string, unknown>>('SELECT * FROM messages ORDER BY id').map((row) => ({ ...row }))
  const before = rows(old)
  old.close()

  const db = await openDatabase(home)
  assert.deepEqual(rows(db), before.map(({ is_start: isStart, ...row }) => ({ ...row, news: isStart ? 'starts' : 'tickets', body: null, from_dispatcher: 0, sub_project_id: null, receiver_sub_project_id: null, waiter_id: null, has_sign_in_rule: 0 })))
  assert.deepEqual(db.all('SELECT * FROM agent_stalls'), [])
  assert.match(readdirSync(`${home}/backups`).join(), /^kanban-v4-[^,]+\.db$/)
  assert.deepEqual({ ...db.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  db.close()
})

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { loadConfig, type Timing } from '../src/server/config.ts'
import { stallOf } from '../src/server/stalls.ts'
import { AGENT_QUERIES, SchemaError, type T3Agent } from '../src/server/t3-agents.ts'
import { T3Db } from '../src/server/t3-db.ts'
import { minutesAgo } from './fake-agents.ts'
import type { FakeT3 } from './fake-t3-store.ts'
import { CHAT, createFakeT3, DEMO, temporaryFolder } from './harness.ts'

const NOW = Date.parse('2030-01-04T12:00:00.000Z')
const MINUTE = 60_000
const at = (minutes: number) => minutesAgo(minutes, NOW)

function defaults(t: TestContext): Timing {
  return loadConfig(temporaryFolder(t)).config.timing
}

/** The T3 database of a chat without agents, and the read of its agents. */
function openChat(t: TestContext) {
  const { t3 } = createFakeT3(join(temporaryFolder(t), 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  t3.addThread({ id: CHAT, projectId: DEMO, title: 'Orchestrator' })
  const logs: string[] = []
  const db = new T3Db(t3.t3Database, (_level, event) => void logs.push(event))
  const read = (chat = CHAT) => db.readAgents(chat, at(24 * 60))!
  const one = (id: string) => read().find(({ threadId }) => threadId === id)!
  return { t3, agents: t3.agents, db, logs, read, one }
}

function agentWith(status: string, fields: Partial<T3Agent> = {}): T3Agent {
  return {
    threadId: 'agent',
    parentId: CHAT,
    parentTitle: null,
    title: 'Agent',
    model: null,
    run: { id: 'run', status, startedAt: at(600), completedAt: null },
    lastActivityAt: at(0),
    hasRequest: false,
    limitResetAt: null,
    isRecent: true,
    hasOpenWork: false,
    hasBackgroundTask: false,
    lostTasksAt: null,
    isBusyBelow: false,
    isActiveBelow: false,
    context: null,
    cacheExpiresAt: null,
    ...fields,
  }
}

test('stallOf: each rule, one millisecond below the limit and at the limit', (t) => {
  const timing = defaults(t)
  const { agentStartMs, agentQuietMs, agentBusyMs, agentLostMs } = timing
  assert.deepEqual([agentStartMs, agentQuietMs, agentBusyMs, agentLostMs].map((ms) => ms / MINUTE), [10, 20, 360, 5])
  const lost = { lostTasksAt: at(0) }
  const cases: [string, T3Agent, number, 'start' | 'quiet' | 'lost'][] = [
    ['queued', agentWith('queued'), agentStartMs, 'start'],
    ['preparing', agentWith('preparing'), agentStartMs, 'start'],
    ['starting', agentWith('starting'), agentStartMs, 'start'],
    ['running', agentWith('running'), agentQuietMs, 'quiet'],
    ['open work', agentWith('running', { hasOpenWork: true }), agentBusyMs, 'quiet'],
    ['busy below', agentWith('running', { isBusyBelow: true }), agentBusyMs, 'quiet'],
    ['no start, busy below', agentWith('queued', { isBusyBelow: true }), agentBusyMs, 'start'],
    ['limit in the past', agentWith('running', { limitResetAt: at(0) }), agentQuietMs, 'quiet'],
    ['lost task', agentWith('completed', lost), agentLostMs, 'lost'],
  ]
  for (const [name, agent, limit, kind] of cases) {
    assert.equal(stallOf(agent, NOW + limit - 1, 0, timing), null, name)
    assert.deepEqual(stallOf(agent, NOW + limit, 0, timing), { kind, since: at(0) }, name)
  }

  const never: [string, T3Agent][] = [
    ['waiting', agentWith('waiting')],
    ['request', agentWith('running', { hasRequest: true })],
    ['request before the start', agentWith('queued', { hasRequest: true })],
    ['limit', agentWith('running', { limitResetAt: at(-1e6) })],
    ['lost task with a request', agentWith('completed', { ...lost, hasRequest: true })],
    ['lost task with a limit', agentWith('completed', { ...lost, limitResetAt: at(-1e6) })],
    ['lost task of an agent that ended long ago', agentWith('completed', { ...lost, isRecent: false })],
    ['lost task with an agent below', agentWith('completed', { ...lost, isActiveBelow: true })],
    ...['completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'].map(
      (status) => [status, agentWith(status)] as [string, T3Agent],
    ),
  ]
  for (const [name, agent] of never) assert.equal(stallOf(agent, NOW + 1e6 * 1000, 0, timing), null, name)
})

test('stallOf: the time counts from the wake, but the stall keeps its last activity', (t) => {
  const timing = defaults(t)
  const quiet = agentWith('running', { lastActivityAt: at(500) })
  assert.equal(stallOf(quiet, NOW + timing.agentQuietMs - 1, NOW, timing), null)
  assert.deepEqual(stallOf(quiet, NOW + timing.agentQuietMs, NOW, timing), { kind: 'quiet', since: at(500) })
  assert.equal(stallOf(quiet, NOW, Infinity, timing), null)
})

test('stallOf: a lost task counts from the latest of its end, the last activity and the wake', (t) => {
  const timing = defaults(t)
  const starts: [T3Agent, number][] = [
    [agentWith('completed', { lostTasksAt: at(0), lastActivityAt: at(30) }), 0],
    [agentWith('completed', { lostTasksAt: at(30), lastActivityAt: at(0) }), 0],
    [agentWith('completed', { lostTasksAt: at(30), lastActivityAt: at(40) }), NOW],
  ]
  for (const [agent, awakeSince] of starts) {
    assert.equal(stallOf(agent, NOW + timing.agentLostMs - 1, awakeSince, timing), null)
    const stall = stallOf(agent, NOW + timing.agentLostMs, awakeSince, timing)
    assert.deepEqual(stall, { kind: 'lost', since: agent.lostTasksAt })
  }
})

test('a tree with three levels, a fork with the same root, and archived threads', (t) => {
  const { t3, agents, read } = openChat(t)
  agents.addRunning({ id: 'owner', parent: CHAT, title: 'Owner: search' }, at(9))
  agents.addRunning({ id: 'tests', parent: 'owner', title: 'Tests for search' }, at(8))
  agents.addRunning({ id: 'deep', parent: 'tests' }, at(7))
  agents.add({ id: 'fork', parent: CHAT, relationship: 'fork' })
  agents.addRunning({ id: 'other', parent: 'fork' }, at(1))
  agents.addRunning({ id: 'gone', parent: CHAT, title: 'Archived' }, at(1))
  agents.addRunning({ id: 'left', parent: 'gone' }, at(3))
  t3.endThread('gone', 'archived_at')
  agents.addRunning({ id: 'deleted', parent: 'owner' }, at(1))
  t3.endThread('deleted', 'deleted_at')
  agents.add({ id: 'idle', parent: CHAT })
  agents.add({ id: 'broken', parent: CHAT })
  agents.run("UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = 'broken'")

  const found = Object.fromEntries(read().map((agent) => [agent.threadId, agent]))
  assert.deepEqual(Object.keys(found).sort(), ['deep', 'left', 'owner', 'tests'])
  assert.deepEqual([found.owner!.parentId, found.owner!.parentTitle], [CHAT, null])
  assert.deepEqual([found.tests!.parentId, found.tests!.parentTitle], ['owner', 'Owner: search'])
  assert.deepEqual([found.left!.parentId, found.left!.parentTitle], ['gone', 'Archived'])
  assert.deepEqual(
    ['owner', 'tests', 'deep'].map((id) => found[id]!.lastActivityAt),
    [at(7), at(7), at(7)],
  )
  assert.deepEqual([found.owner!.isActiveBelow, found.deep!.isActiveBelow], [true, false])
  assert.deepEqual(read('fork').map(({ threadId }) => threadId), ['other'])
  assert.deepEqual(read('owner').map(({ threadId }) => threadId).sort(), ['deep', 'tests'])
})

test('a child on level 3 and a child without a run keep the parent alive', (t) => {
  const timing = defaults(t)
  const { agents, one } = openChat(t)
  agents.addRunning({ id: 'owner', parent: CHAT }, at(50))
  agents.addRunning({ id: 'middle', parent: 'owner' }, at(50))
  agents.addRunning({ id: 'deep', parent: 'middle' }, at(50))
  const isStalled = () => stallOf(one('owner'), NOW, 0, timing) !== null
  assert.equal(isStalled(), true)
  agents.addItem('deep', { at: at(2) })
  assert.equal(isStalled(), false)
  assert.equal(one('owner').lastActivityAt, at(2))
  agents.add({ id: 'inside', parent: 'owner' })
  const item = agents.addItem('inside', { type: 'command_execution', status: 'running', at: at(1) })
  assert.equal(one('owner').lastActivityAt, at(1))
  assert.equal(one('owner').isBusyBelow, true)
  agents.endItem(item, at(1))
  assert.equal(one('owner').isBusyBelow, false)
})

test('a run that waits behind another one is no stall, and its time starts at the end of that one', (t) => {
  const timing = defaults(t)
  const { agents, one } = openChat(t)
  const first = agents.addRunning({ id: 'agent', parent: CHAT }, at(500))
  agents.addItem('agent', { at: at(1) })
  const second = agents.addRun('agent', { status: 'queued', requestedAt: at(400) })
  assert.equal(one('agent').run.id, first)
  assert.equal(stallOf(one('agent'), NOW, 0, timing), null)
  // One more run in the queue was cancelled in the meantime.
  agents.run("UPDATE orchestration_v2_projection_runs SET ordinal = 3 WHERE run_id = ?", second)
  agents.run(
    `INSERT INTO orchestration_v2_projection_runs VALUES ('cancelled', 'agent', 2, 'cancelled', ?, '{}', ?, NULL)`,
    at(300),
    at(390),
  )
  agents.endRun(first, at(9))
  assert.equal(one('agent').run.id, second)
  assert.equal(one('agent').lastActivityAt, at(9))
  assert.equal(stallOf(one('agent'), NOW, 0, timing), null)
  assert.deepEqual(stallOf(one('agent'), NOW + MINUTE, 0, timing), { kind: 'start', since: at(9) })
})

test('a run in the queue with a smaller number than the one that works is no stall', (t) => {
  const timing = defaults(t)
  const { agents, one } = openChat(t)
  agents.add({ id: 'agent', parent: CHAT })
  const queued = agents.addRun('agent', { status: 'queued', requestedAt: at(600) })
  const working = agents.addRun('agent', { status: 'running', startedAt: at(500) })
  agents.addItem('agent', { at: at(1) })
  assert.equal(one('agent').run.id, working)
  assert.equal(stallOf(one('agent'), NOW, 0, timing), null)
  agents.endRun(working, at(9))
  assert.deepEqual([one('agent').run.id, one('agent').lastActivityAt], [queued, at(9)])
  assert.equal(stallOf(one('agent'), NOW, 0, timing), null)
})

test('the activity counts from the start of the current run and from the last 50 items', (t) => {
  const { agents, one } = openChat(t)
  const first = agents.addRunning({ id: 'agent', parent: CHAT }, at(90))
  agents.endRun(first, at(80))
  agents.addRun('agent', { status: 'running', startedAt: at(70), requestedAt: at(75) })
  assert.equal(one('agent').lastActivityAt, at(70))
  for (let index = 0; index < 60; index++) agents.addItem('agent', { at: at(60 - index / 10) })
  assert.equal(one('agent').lastActivityAt, at(60 - 5.9))
})

test('open work, requests, limits, context and cache', (t) => {
  const { agents, one } = openChat(t)
  const run = agents.addRunning({ id: 'agent', parent: CHAT }, at(5))
  assert.deepEqual([one('agent').context, one('agent').cacheExpiresAt, one('agent').model], [null, null, 'demo-model'])
  for (const type of ['command_execution', 'dynamic_tool', 'subagent']) {
    for (const status of ['pending', 'running', 'waiting']) {
      const item = agents.addItem('agent', { type, status, at: at(4) })
      assert.equal(one('agent').hasOpenWork, true, `${type} ${status}`)
      agents.endItem(item, at(4))
    }
  }
  const message = agents.addItem('agent', { status: 'running', at: at(4) })
  assert.equal(one('agent').hasOpenWork, false)
  agents.endItem(message, at(4))

  agents.setTasks('agent', ['build'], at(4))
  assert.deepEqual([one('agent').hasOpenWork, one('agent').hasBackgroundTask], [true, true])
  agents.setTasks('agent', [], at(4))
  assert.deepEqual([one('agent').hasOpenWork, one('agent').hasBackgroundTask], [false, false])

  const request = agents.addRequest('agent')
  assert.equal(one('agent').hasRequest, true)
  agents.closeRequest(request)
  assert.equal(one('agent').hasRequest, false)
  const link = agents.addItem('agent', { type: 'link_request', status: 'waiting', at: at(4) })
  assert.equal(one('agent').hasRequest, true)
  agents.endItem(link, at(4))

  agents.setLimit('agent', 'another-run', at(-60))
  assert.equal(one('agent').limitResetAt, null)
  agents.setLimit('agent', run, at(-60))
  assert.equal(one('agent').limitResetAt, at(-60))

  agents.addTurn('agent', { usedTokens: 1, maxTokens: 2 })
  agents.addTurn('agent', { usedTokens: 124_000, maxTokens: 1_000_000, promptCacheExpiresAt: at(-41) })
  assert.deepEqual(one('agent').context, { usedTokens: 124_000, maxTokens: 1_000_000, compactAt: null })
  assert.equal(one('agent').cacheExpiresAt, at(-41))
  agents.addTurn('agent', { usedTokens: 1, maxTokens: 258_000, autoCompactThreshold: 200_000 })
  assert.equal(one('agent').context!.compactAt, 200_000)
  agents.addTurn('agent', { usedTokens: 1, maxTokens: null })
  assert.equal(one('agent').context, null)
  agents.addTurn('agent', null)
  assert.deepEqual([one('agent').context, one('agent').cacheExpiresAt], [null, null])
})

test('an agent that ended long ago is in the list only for a thread below it', (t) => {
  const { agents, read, one } = openChat(t)
  for (const [id, hours] of [['old', 30], ['parent', 30], ['new', 20]] as const) {
    const run = agents.addRunning({ id, parent: CHAT }, at(hours * 60 + 5))
    agents.endRun(run, at(hours * 60), { tasks: ['forgotten'] })
  }
  assert.deepEqual(read().map(({ threadId }) => threadId), ['new'])
  agents.addRunning({ id: 'child', parent: 'parent' }, at(1))
  assert.deepEqual(read().map(({ threadId }) => threadId).sort(), ['child', 'new', 'parent'])
  assert.deepEqual([one('parent').isActiveBelow, one('parent').isBusyBelow], [true, false])
})

test('a thread without a run matters only if its newest item is later', (t) => {
  const timing = defaults(t)
  const { agents, read, one } = openChat(t)
  const days = (count: number) => at(count * 24 * 60)
  const run = agents.addRunning({ id: 'owner', parent: CHAT }, days(32))
  agents.endRun(run, days(31.1), { tasks: ['build'] })
  agents.setTasks('owner', [], days(31))
  agents.add({ id: 'empty', parent: 'owner' })
  agents.add({ id: 'inside', parent: 'owner' })
  agents.addItem('inside', { type: 'command_execution', status: 'running', at: days(31) })
  agents.addRequest('inside')
  assert.deepEqual(read(), [])

  agents.addItem('inside', { at: at(5) })
  assert.deepEqual(read().map(({ threadId }) => threadId), ['owner'])
  const { isRecent, lostTasksAt, lastActivityAt } = one('owner')
  assert.deepEqual([isRecent, lostTasksAt, lastActivityAt], [false, days(31), at(5)])
  assert.equal(stallOf(one('owner'), NOW, 0, timing), null)
})

/** Tasks of an agent: the end of its run 60 minutes ago, and what happened later. */
type Later = (chat: ReturnType<typeof openChat>, run: string) => void

const LOST_TASKS: { name: string; atEnd: string[]; status?: string; later: Later; expected: string | null }[] = [
  { name: 'gone later', atEnd: ['build'], later: ({ agents }) => agents.setTasks('agent', [], at(50)), expected: at(50) },
  {
    name: 'more empty events after it',
    atEnd: ['build'],
    later: ({ agents }) => [50, 40, 30].forEach((minutes) => agents.setTasks('agent', [], at(minutes))),
    expected: at(50),
  },
  { name: 'empty at the end', atEnd: [], later: ({ agents }) => agents.setTasks('agent', [], at(50)), expected: null },
  {
    name: 'one of two is open',
    atEnd: ['build', 'test'],
    later: ({ agents }) => agents.setTasks('agent', ['test'], at(50)),
    expected: null,
  },
  {
    name: 'a task again after the empty list',
    atEnd: ['build'],
    later: ({ agents }) => {
      agents.setTasks('agent', [], at(50))
      agents.setTasks('agent', ['build'], at(40))
      agents.setTasks('agent', [], at(30))
    },
    expected: at(30),
  },
  {
    name: 'a new run',
    atEnd: ['build'],
    later: ({ agents }) => {
      agents.setTasks('agent', [], at(50))
      agents.addRun('agent', { status: 'running', startedAt: at(49) })
    },
    expected: null,
  },
  ...['failed', 'interrupted'].map((status) => ({
    name: `the run is ${status}`,
    atEnd: ['build'],
    status,
    later: (({ agents }) => agents.setTasks('agent', [], at(50))) as Later,
    expected: null,
  })),
  {
    name: 'an event of another provider thread',
    atEnd: ['build'],
    later: ({ agents }) => {
      agents.setTasks('agent', [], at(50), 'provider-other')
      agents.run("UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}', updated_at = ?", at(50))
    },
    expected: null,
  },
  {
    name: 'stopped after the end',
    atEnd: ['build'],
    later: ({ agents }) => {
      agents.addItem('agent', { type: 'run_interrupt_request', at: at(55) })
      agents.setTasks('agent', [], at(50))
    },
    expected: null,
  },
  {
    name: '60 other events after the end of the tasks, with a payload that nobody reads',
    atEnd: ['build'],
    later: ({ agents }) => {
      agents.setTasks('agent', [], at(50))
      for (let index = 0; index < 60; index++) agents.addEvent('agent', 'thread.updated', at(40), '{')
    },
    expected: at(50),
  },
  {
    name: '60 events with an empty list',
    atEnd: ['build'],
    later: ({ agents }) => {
      for (let index = 0; index < 60; index++) agents.setTasks('agent', [], at(50 - index / 10))
    },
    expected: at(50),
  },
  {
    name: 'no event at the end of the run, so an older one does not count',
    atEnd: [],
    later: ({ agents }) => {
      agents.run("DELETE FROM orchestration_events WHERE occurred_at = ?", at(60))
      agents.run("DELETE FROM orchestration_events WHERE occurred_at = ?", at(64))
      agents.setTasks('agent', [], at(50))
    },
    expected: null,
  },
]

test('lostTasksAt', async (t) => {
  for (const { name, atEnd, status, later, expected } of LOST_TASKS) {
    await t.test(name, (t) => {
      const chat = openChat(t)
      const run = chat.agents.addRunning({ id: 'agent', parent: CHAT }, at(70))
      chat.agents.setTasks('agent', ['build'], at(65))
      chat.agents.setTasks('agent', [], at(64))
      chat.agents.endRun(run, at(60), { status, tasks: atEnd })
      later(chat, run)
      // A provider without the list, next to it.
      const other = chat.agents.addRunning({ id: 'plain', parent: CHAT }, at(70))
      chat.agents.endRun(other, at(60))
      chat.agents.setTasks('plain', undefined, at(50))
      assert.equal(chat.one('agent').lostTasksAt, expected)
      assert.equal(chat.one('plain').lostTasksAt, null)
    })
  }
})

test('no query reads a whole table', (t) => {
  const { t3 } = openChat(t)
  const database = new DatabaseSync(t3.t3Database, { readOnly: true })
  t.after(() => database.close())
  for (const [name, query] of Object.entries(AGENT_QUERIES)) {
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]
    const details = plan.map(({ detail }) => detail).join('\n')
    assert.match(details, /SEARCH orchestration_/, name)
    assert.doesNotMatch(details, /SCAN orchestration_/, `${name}: ${details}`)
  }
})

test('750 threads take less than 100 ms', (t) => {
  const { t3, read } = openChat(t)
  fillWithThreads(t3, 750)
  read()
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now()
    assert.equal(read().length, 150)
    return performance.now() - start
  })
  // The fastest one, because other processes use the Mac too.
  assert.ok(Math.min(...times) < 100, `${times.map(Math.round).join(', ')} ms`)
})

/** Each thread has 60 items and a turn. One of five ended in the last 24 hours, twice as many as in a large chat. */
function fillWithThreads(t3: FakeT3, count: number): void {
  const database = new DatabaseSync(t3.t3Database)
  const p = 'orchestration_v2_projection_'
  const numbers = (max: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${max})`
  database.exec(`BEGIN;
    ${numbers(count)} INSERT INTO ${p}threads SELECT 't' || i, '${DEMO}', '${at(9)}', '${at(9)}', NULL, NULL,
      json_object('lineage', json_object('parentThreadId', CASE WHEN i <= 50 THEN '${CHAT}' ELSE 't' || (i - 50) END,
        'relationshipToParent', 'subagent', 'rootThreadId', '${CHAT}'), 'text', '${'x'.repeat(2000)}'), 'T' || i, 'p' || i FROM n;
    ${numbers(count)} INSERT INTO ${p}runs SELECT 'r' || i, 't' || i, 1, 'completed',
      CASE WHEN i % 5 = 0 THEN '${at(5)}' ELSE '${at(25 * 60)}' END,
      json_object('startedAt', '${at(9)}', 'modelSelection', json_object('model', 'demo-model')), '${at(9)}', NULL FROM n;
    ${numbers(count * 60)} INSERT INTO ${p}turn_items SELECT 'i' || i, 't' || (i % ${count} + 1), 'r' || (i % ${count} + 1),
      i, 'command_execution', 'completed', '${at(6)}', '{}' FROM n;
    ${numbers(count)} INSERT INTO ${p}provider_threads SELECT 'p' || i, 't' || i, '${at(4)}',
      json_object('id', 'p' || i, 'pendingBackgroundTasks', json_array()), NULL FROM n;
    ${numbers(count)} INSERT INTO ${p}provider_turns SELECT 'v' || i, 'p' || i, 1,
      json_object('tokenUsage', json_object('usedTokens', 5, 'maxTokens', 10)) FROM n;
    COMMIT`)
  database.close()
}

test('a database that does not match is a SchemaError, and one that is away is not', (t) => {
  const p = 'orchestration_v2_projection_'
  const changes: [string, string][] = [
    ['a missing table', `DROP TABLE ${p}provider_turns`],
    ['a missing column', `ALTER TABLE ${p}threads DROP COLUMN title`],
    ['the event log', 'ALTER TABLE orchestration_events RENAME TO events'],
    ['a missing index of the threads', `DROP INDEX ${p}threads_root_thread_idx`],
    ['a missing index of the events, so that another one needs a sort', 'DROP INDEX idx_orch_events_stream_sequence'],
    [
      'no index of the events',
      'DROP INDEX idx_orch_events_stream_sequence; DROP INDEX idx_orch_events_stream_version',
    ],
    ['an unknown status', `UPDATE ${p}runs SET status = 'paused'`],
    ['a wrong time', `UPDATE ${p}runs SET requested_at = 'soon'`],
    ['a wrong type', `UPDATE ${p}runs SET payload_json = '{"startedAt":5}'`],
    ['a list that is none', `UPDATE ${p}provider_threads SET payload_json = '{"pendingBackgroundTasks":{}}'`],
    ['an unknown number', `UPDATE ${p}provider_turns SET payload_json = '{"tokenUsage":{"usedTokens":"many"}}'`],
  ]
  for (const [name, change] of changes) {
    const { t3, agents, read, logs } = openChat(t)
    agents.addRunning({ id: 'agent', parent: CHAT }, at(5))
    agents.setTasks('agent', [], at(5))
    agents.addTurn('agent', { usedTokens: 1, maxTokens: 2 })
    assert.equal(read().length, 1)
    const database = new DatabaseSync(t3.t3Database)
    database.exec(change)
    database.close()
    assert.throws(read, SchemaError, name)
    assert.deepEqual(logs, [], name)
  }
  const { agents, read, logs } = openChat(t)
  agents.addRunning({ id: 'agent', parent: CHAT }, at(5))
  agents.run(`UPDATE ${p}runs SET payload_json = '{'`)
  assert.equal(read(), null)
  assert.deepEqual(logs, ['t3-db.unavailable'])
  assert.equal(new T3Db('/nowhere/t3.sqlite', () => {}).readAgents(CHAT, at(0)), null)
})

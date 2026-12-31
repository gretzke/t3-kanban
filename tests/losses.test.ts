import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/server/config.ts'
import { hasRecovered, lossOf, type DispatcherRow } from '../src/server/losses.ts'
import type { Stall } from '../src/server/stalls.ts'
import { T3Db, THREAD_QUERIES, type LastTurn } from '../src/server/t3-db.ts'
import { minutesAgo } from './fake-agents.ts'
import { CHAT, createFakeT3, DEMO, temporaryFolder } from './harness.ts'

const NOW = Date.parse('2030-01-04T12:00:00.000Z')
const MINUTE = 60_000
const at = (minutes: number) => minutesAgo(minutes, NOW)

function turnWith(status: string | null, fields: Partial<LastTurn> = {}, endedAt: string | null = null): LastTurn {
  const run = status === null ? null : { id: 'run-1', status, endedAt }
  return { goneAt: null, run, isStopped: false, resetAt: null, lastActivityAt: at(30), ...fields }
}

test('lossOf: each rule, one millisecond below the limit and at the limit', (t) => {
  const { timing } = loadConfig(temporaryFolder(t)).config
  assert.equal(timing.dispatcherLostMs, 10 * MINUTE)
  const check = (turn: LastTurn, time = NOW, stall: Stall | null = null, awakeSince = 0) =>
    lossOf(turn, stall, time, awakeSince, timing)
  const failed = (status: string, fields: Partial<LastTurn> = {}) => turnWith(status, fields, at(10))

  for (const status of ['failed', 'interrupted']) {
    assert.equal(check(failed(status), NOW - 1), null, status)
    assert.deepEqual(check(failed(status)), { reason: 'failed', since: at(10), runId: 'run-1' })
  }
  assert.equal(check(failed('interrupted', { isStopped: true })), null)
  for (const status of ['completed', 'cancelled', 'running', 'queued', 'waiting']) assert.equal(check(failed(status)), null, status)
  assert.equal(check(turnWith(null)), null)

  // The Mac slept since the failure.
  assert.equal(check(failed('failed'), NOW, null, NOW - 10 * MINUTE + 1), null)
  assert.equal(check(failed('failed'), NOW, null, NOW - 10 * MINUTE)!.reason, 'failed')

  // The end of a usage limit counts if it is later.
  assert.equal(check(failed('failed', { resetAt: at(-60) })), null)
  assert.equal(check(failed('failed', { resetAt: at(9) })), null)
  assert.equal(check(failed('failed', { resetAt: at(9) }), NOW + MINUTE)!.since, at(9))
  assert.equal(check(failed('failed', { resetAt: at(20) }))!.since, at(10))

  const gone = { reason: 'gone', since: at(1), runId: 'run-1' }
  assert.deepEqual(check(failed('failed', { goneAt: at(1) }), NOW, { kind: 'quiet', since: at(25) }), gone)
  for (const kind of ['start', 'quiet'] as const) {
    assert.deepEqual(check(turnWith('running'), NOW, { kind, since: at(25) }), { reason: 'stalled', since: at(25), runId: 'run-1' })
  }
  assert.equal(check(turnWith('completed'), NOW, { kind: 'lost', since: at(25) }), null)
})

test('hasRecovered: each rule', () => {
  const row = (reason: DispatcherRow['lost_reason']): DispatcherRow => ({
    thread_id: 'dispatcher', project_id: DEMO, buffers_json: '[]', lost_reason: reason, lost_since: at(20), lost_run_id: 'run-1', alert_id: null,
  })
  const newRun = (status: string) => ({ run: { id: 'run-2', status, endedAt: null } })
  const failed = turnWith('failed', {}, at(1))
  for (const reason of ['gone', 'failed', 'stalled'] as const) {
    assert.equal(hasRecovered(row(reason), turnWith('completed', { goneAt: at(5) }, at(1))), false, reason)
    assert.equal(hasRecovered(row(reason), turnWith('running', newRun('running'))), true, reason)
    assert.equal(hasRecovered(row(reason), turnWith('completed', {}, at(1))), true, reason)
  }
  assert.equal(hasRecovered(row('gone'), failed), true)
  for (const reason of ['failed', 'stalled'] as const) {
    assert.equal(hasRecovered(row(reason), failed), false, reason)
    assert.equal(hasRecovered(row(reason), turnWith('interrupted', {}, at(1))), false, reason)
    assert.equal(hasRecovered(row(reason), turnWith('interrupted', { isStopped: true }, at(1))), true, reason)
    assert.equal(hasRecovered(row(reason), turnWith('running', { lastActivityAt: at(20) })), false, reason)
    assert.equal(hasRecovered(row(reason), turnWith('running', { lastActivityAt: null })), false, reason)
    for (const status of ['queued', 'preparing', 'starting']) {
      assert.equal(hasRecovered(row(reason), turnWith(status, { lastActivityAt: at(1) })), false, `${reason} ${status}`)
    }
    assert.equal(hasRecovered(row(reason), turnWith('failed')), false, reason)
    const later = new Date(NOW - 20 * MINUTE + 1).toISOString()
    assert.equal(hasRecovered(row(reason), turnWith('running', { lastActivityAt: later })), true, reason)
  }
})

function openThreads(t: TestContext) {
  const { t3 } = createFakeT3(join(temporaryFolder(t), 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  for (const id of [CHAT, 'other']) t3.addThread({ id, projectId: DEMO, title: id })
  const logs: string[] = []
  return { t3, agents: t3.agents, logs, db: new T3Db(t3.t3Database, (_level, event) => void logs.push(event)) }
}

test('lastTurn: the active run wins over a later one that failed', (t) => {
  const { t3, agents, db } = openThreads(t)
  assert.equal(db.lastTurn('unknown'), null)
  agents.add({ id: 'agent', parent: CHAT })
  assert.deepEqual(db.lastTurn('agent'), { goneAt: null, run: null, isStopped: false, resetAt: null, lastActivityAt: null })

  const running = agents.addRun('agent', { status: 'running' })
  agents.addItem('agent', { at: at(4) })
  agents.addRun('agent', { status: 'failed', completedAt: at(2) })
  assert.deepEqual(db.lastTurn('agent')!.run, { id: running, status: 'running', endedAt: null })
  assert.equal(db.lastTurn('agent')!.lastActivityAt, at(4))
  agents.endRun(running, at(3))
  assert.equal(db.lastTurn('agent')!.run!.status, 'failed')

  t3.addTurn('agent', { status: 'failed', endedAt: at(1), resetAt: at(-60) })
  assert.equal(db.lastTurn('agent')!.resetAt, at(-60))
  t3.addTurn('agent', { status: 'interrupted', endedAt: at(0), stopped: true })
  assert.equal(db.lastTurn('agent')!.isStopped, true)
  t3.endThread('agent', 'deleted_at')
  assert.notEqual(db.lastTurn('agent')!.goneAt, null)
})

test('threadsAbove: only a way of subagents to the chat counts', (t) => {
  const { agents, db } = openThreads(t)
  agents.add({ id: 'one', parent: CHAT })
  agents.add({ id: 'two', parent: 'one' })
  agents.add({ id: 'three', parent: 'two' })
  assert.deepEqual(db.threadsAbove('one', CHAT), [])
  assert.deepEqual(db.threadsAbove('three', CHAT), ['two', 'one'])
  agents.add({ id: 'fork', parent: 'one', relationship: 'fork' })
  agents.add({ id: 'below-fork', parent: 'fork' })
  agents.add({ id: 'loop', parent: 'one' })
  agents.run(`UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.lineage.parentThreadId', 'loop') WHERE thread_id = 'loop'`)
  for (const id of ['fork', 'below-fork', 'loop', 'unknown', CHAT]) assert.equal(db.threadsAbove(id, CHAT), 'outside', id)
  assert.equal(db.threadsAbove('three', 'other'), 'outside')
  const away = new T3Db('/tmp/no-such-folder/t3.sqlite', () => {})
  assert.equal(away.threadsAbove('three', CHAT), null)
  assert.equal(away.lastTurn('three'), null)
})

const P = 'orchestration_v2_projection_'

for (const [name, sql] of Object.entries({
  'an unknown run status': `UPDATE ${P}runs SET status = 'sleeping'`,
  'an end that is no time': `UPDATE ${P}runs SET completed_at = 'soon'`,
  'an archive that is no time': `UPDATE ${P}threads SET archived_at = 'soon' WHERE thread_id = 'agent'`,
  'an activity that is no time': `UPDATE ${P}turn_items SET updated_at = 'zzz'`,
  'a limit that is no time': `UPDATE ${P}turn_items SET payload_json = json_set(payload_json, '$.failure.resetAt', 'soon')`,
  'a missing index': `DROP INDEX ${P}runs_thread_ordinal_idx; DROP INDEX ${P}runs_thread_status_idx`,
})) {
  test(`${name}: lastTurn tells nothing, and the log has one line`, (t) => {
    const { t3, agents, db, logs } = openThreads(t)
    agents.add({ id: 'agent', parent: CHAT })
    t3.addTurn('agent', { status: 'failed', endedAt: at(1), resetAt: at(-60) })
    assert.notEqual(db.lastTurn('agent'), null)
    for (const statement of sql.split('; ')) agents.run(statement)
    for (let check = 0; check < 3; check++) assert.equal(db.lastTurn('agent'), null)
    assert.deepEqual(logs, ['t3-db.changed'])
    if (name === 'a missing index') assert.equal(db.threadsAbove('agent', CHAT), null)
  })
}

test('no query about one thread reads a whole table', (t) => {
  const { t3 } = openThreads(t)
  const database = new DatabaseSync(t3.t3Database, { readOnly: true })
  t.after(() => database.close())
  for (const [name, query] of Object.entries(THREAD_QUERIES)) {
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]
    const details = plan.map(({ detail }) => detail).join('\n')
    assert.match(details, /SEARCH orchestration_/, name)
    assert.doesNotMatch(details, /SCAN orchestration_/, `${name}: ${details}`)
  }
})

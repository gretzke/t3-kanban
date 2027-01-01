import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { CANCEL_WAKES, hasRecovered, isRepairing, isShown, keepsAll, lossOf, nextLoss, type DispatcherRow } from '../src/server/losses.ts'
import { HEARD_SIGN_IN_DONE, WAKE_QUERIES } from '../src/server/outbox.ts'
import type { Stall } from '../src/server/stalls.ts'
import { DRIVER_QUERIES, MESSAGE_QUERIES, PROVIDER_QUERIES, T3Db, renewalCommand, THREAD_QUERIES, type LastTurn } from '../src/server/t3-db.ts'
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
    wake_id: null, wakes: 0,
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

test('a handover never changes to another loss', (t) => {
  const { timing } = loadConfig(temporaryFolder(t)).config
  const row: DispatcherRow = {
    thread_id: 'dispatcher', project_id: DEMO, buffers_json: '[]', lost_reason: 'handed_over', lost_since: at(20), lost_run_id: null, alert_id: 1,
    wake_id: null, wakes: 0,
  }
  for (const turn of [turnWith('running'), turnWith('completed', {}, at(1)), turnWith('failed', {}, at(15)), turnWith('completed', { goneAt: at(5) })]) {
    assert.equal(nextLoss(row, turn, { kind: 'quiet', since: at(25) }, NOW, 0, timing), null)
  }
  assert.deepEqual((['gone', 'handed_over', 'failed', 'stalled', null] as const).map(keepsAll), [true, true, false, false, false])
})

test('isShown and isRepairing: a failure counts only after the wakes of the board, and a start only for some time', async (t) => {
  const home = temporaryFolder(t)
  const { config } = loadConfig(home)
  const app = { config, db: await openDatabase(home) } as unknown as App
  t.after(() => app.db.close())
  app.db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES (?, 'Demo', '/tmp/demo', 'DEMO', '')", DEMO)
  const insert = (state: string, attemptAt: string | null) =>
    app.db.insert(
      `INSERT INTO messages (project_id, kind, news, ref, state, attempt_at, next_try_at, created_at, updated_at)
       VALUES (?, 'board', 'wake', ?, ?, ?, '', '', '')`,
      DEMO, `kb-${state}-${attemptAt}`, state, attemptAt,
    )
  const [pending, sending] = [insert('pending', null), insert('sending', at(20))]
  const [old, fresh] = [insert('sent', at(10)), insert('sent', new Date(NOW - 10 * MINUTE + 1).toISOString())]
  const cancelled = insert('cancelled', at(1))
  const rowWith = (fields: Partial<DispatcherRow>): DispatcherRow => ({
    thread_id: 'dispatcher', project_id: DEMO, buffers_json: '[]', lost_reason: 'failed', lost_since: at(20), lost_run_id: null, alert_id: null,
    wake_id: null, wakes: 0, ...fields,
  })
  const check = (fields: Partial<DispatcherRow>) => {
    const row = rowWith(fields)
    return [isShown(app, row, NOW), isRepairing(app, row, NOW)]
  }
  for (const reason of ['gone', 'stalled'] as const) {
    assert.deepEqual(check({ lost_reason: reason }), [true, false], reason)
    // The wake of the user was for the failure before that.
    assert.deepEqual(check({ lost_reason: reason, wakes: 3, wake_id: fresh }), [true, false], reason)
  }
  for (const reason of ['handed_over', null] as const) assert.deepEqual(check({ lost_reason: reason, wakes: 3 }), [false, false], String(reason))
  for (const wakes of [0, 1]) assert.deepEqual(check({ wakes, wake_id: old }), [false, false], String(wakes))
  for (const id of [pending, sending, fresh]) {
    assert.deepEqual(check({ wakes: 2, wake_id: id }), [false, false], String(id))
    assert.deepEqual(check({ wakes: 3, wake_id: id }), [true, true], String(id))
    assert.deepEqual(check({ lost_reason: 'gone', alert_id: id }), [true, true], String(id))
  }
  for (const id of [old, cancelled, null]) {
    assert.deepEqual(check({ wakes: 2, wake_id: id }), [true, false], String(id))
    assert.deepEqual(check({ wakes: 3, wake_id: id, alert_id: id }), [true, false], String(id))
  }
})

test('the driver, the first task and a command in a thread', (t) => {
  const { t3, agents, db } = openThreads(t)
  assert.deepEqual([db.driverOf(CHAT), db.firstTask(CHAT), db.driverOf('unknown'), db.firstTask('unknown')], [null, null, null, null])
  agents.setDriver(CHAT, 'codex')
  agents.setTasks(CHAT, [], at(1))
  agents.setDriver('other', 'claudeAgent')
  assert.deepEqual([CHAT, 'other'].map((id) => renewalCommand(db.driverOf(id)!)), ['/compact', '/clear'])
  assert.deepEqual([renewalCommand('other'), renewalCommand(null)], [null, null])

  const start = new Date().toISOString()
  assert.equal(db.hasCommand(CHAT, '/compact', start), false)
  t3.addMessage(CHAT, 'Do /compact')
  assert.equal(db.hasCommand(CHAT, '/compact', start), false)
  t3.addMessage(CHAT, ' /compact ')
  assert.equal(db.hasCommand(CHAT, '/compact', start), true)
  assert.equal(db.hasCommand('other', '/compact', start), false)
  assert.equal(db.hasCommand(CHAT, '/compact', new Date(Date.now() + 1000).toISOString()), false)
  assert.equal(db.firstTask(CHAT), 'Do /compact')
  const away = new T3Db('/tmp/no-such-folder/t3.sqlite', () => {})
  // A provider that nobody can read is not the same as one that the board does not know.
  assert.deepEqual([away.driverOf(CHAT), away.firstTask(CHAT), away.hasCommand(CHAT, '/compact', start)], [undefined, null, null])
})

test('hasCompletedSince: only a completed turn that ended after the time, whatever came after it', (t) => {
  const { t3, db } = openThreads(t)
  assert.equal(db.hasCompletedSince(CHAT, ''), false)
  t3.addTurn(CHAT, { status: 'failed', endedAt: at(6) })
  assert.equal(db.hasCompletedSince(CHAT, ''), false)
  t3.addTurn(CHAT, { status: 'completed', endedAt: at(5) })
  t3.addTurn(CHAT, { status: 'failed', endedAt: at(4) })
  assert.deepEqual(['', at(6), at(5), at(4)].map((since) => db.hasCompletedSince(CHAT, since)), [true, true, false, false])
  assert.equal(db.hasCompletedSince('other', ''), false)
  assert.equal(new T3Db('/tmp/no-such-folder/t3.sqlite', () => {}).hasCompletedSince(CHAT, ''), null)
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

test('the context and the open work of one thread', (t) => {
  const { agents, db } = openThreads(t)
  agents.add({ id: 'agent', parent: CHAT })
  assert.equal(db.contextOfThread('agent'), null)
  assert.equal(db.contextOfThread('unknown'), null)
  const idle = { hasBackgroundTask: false, hasQueuedRun: false }
  assert.equal(db.openWorkOf('unknown'), null)
  assert.deepEqual(db.openWorkOf('agent'), idle)
  agents.addTurn('agent', { usedTokens: 120_000, maxTokens: 1_000_000 })
  agents.addTurn('agent', { usedTokens: 40_000, maxTokens: 200_000 })
  assert.deepEqual(db.contextOfThread('agent'), { usedTokens: 40_000, maxTokens: 200_000, compactAt: null })
  agents.addTurn('agent', null)
  assert.equal(db.contextOfThread('agent'), null)

  agents.setTasks('agent', ['build'], at(3))
  assert.deepEqual(db.openWorkOf('agent'), { ...idle, hasBackgroundTask: true })
  agents.setTasks('agent', undefined, at(2))
  agents.addRun('agent', { status: 'running' })
  assert.deepEqual(db.openWorkOf('agent'), idle)
  agents.addRun('agent', { status: 'queued' })
  assert.deepEqual(db.openWorkOf('agent'), { ...idle, hasQueuedRun: true })
  const away = new T3Db('/tmp/no-such-folder/t3.sqlite', () => {})
  assert.deepEqual([away.contextOfThread('agent'), away.openWorkOf('agent')], [null, null])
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

test('no query about wakes or completed sign-ins reads the whole table of messages', async (t) => {
  const home = temporaryFolder(t)
  const db = await openDatabase(home)
  t.after(() => db.close())
  const queries = { ...WAKE_QUERIES, cancelFailedWake: CANCEL_WAKES.failed, cancelWakes: CANCEL_WAKES.all, heard: HEARD_SIGN_IN_DONE }
  for (const [name, query] of Object.entries(queries)) {
    const details = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).map(({ detail }) => detail).join('\n')
    const index = name === 'heard' ? /messages_sign_ins \(thread_id=\? AND attempt_at>\?\)/
      : name === 'lastRenewal' ? /messages_wakes \(thread_id=\?\)/ : /messages_open \(project_id=\?\)/
    assert.match(details, index, `${name}: ${details}`)
    assert.doesNotMatch(details, /SCAN/, `${name}: ${details}`)
  }
})

test('no query about one thread reads a whole table', (t) => {
  const { t3 } = openThreads(t)
  const database = new DatabaseSync(t3.t3Database, { readOnly: true })
  t.after(() => database.close())
  for (const [name, query] of Object.entries({ ...THREAD_QUERIES, ...PROVIDER_QUERIES, ...DRIVER_QUERIES, ...MESSAGE_QUERIES })) {
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]
    const details = plan.map(({ detail }) => detail).join('\n')
    assert.match(details, /SEARCH orchestration_/, name)
    assert.doesNotMatch(details, /SCAN orchestration_/, `${name}: ${details}`)
  }
})

import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { standingText } from '../src/cli/format.ts'
import { listProcesses } from '../src/server/processes.ts'
import { endStanding, pauseStanding } from '../src/server/standing.ts'
import { HOUR, MINUTE } from './schedule-app.ts'
import { dataOf, StandingApp } from './standing-app.ts'

/* Failures and limits of the runs of standing tasks. */

const DAY = 24 * HOUR
const WEEK = 7 * 24 * 60
const DONE = { result: 'done', log: 'Did it' }

const script = (text: string) => ({ check: { kind: 'script' as const, script: text } })
const inTime = (ms: number) => new Date(Date.now() + ms).toISOString()

test('the waits after a failed check, the pause after 3, and a good run', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  const bad = join(worker.folder, 'bad')
  writeFileSync(bad, '')
  const key = await world.started({ ...script(`${worker.script}[ ! -f '${bad}' ] || exit 9`), intervalMinutes: 1 })
  await world.pass(5 * MINUTE - 1000)
  assert.equal(worker.checks, 1)
  await world.pass(1000)
  assert.deepEqual([worker.checks, world.row(key).failures], [2, 2])
  await world.pass(30 * MINUTE - 1000)
  assert.equal(worker.checks, 2)
  assert.deepEqual(world.notes(), [])
  await world.pass(1000)
  assert.deepEqual([worker.checks, world.task(key).state, world.task(key).pausedBy, world.task(key).pauseReason], [3, 'paused', 'board', 'failures'])
  assert.deepEqual(world.notes(), [['delivery_failed', 'S-1 Watch the shop', 'Paused after 3 failed runs']])
  await world.pass(DAY)
  assert.equal(worker.checks, 3)

  world.start(key)
  await world.idle()
  assert.deepEqual([worker.checks, world.row(key).failures], [4, 1])
  rmSync(bad)
  await world.pass(5 * MINUTE)
  const { failures, error, retry_at: retry } = world.row(key)
  assert.deepEqual([worker.checks, failures, error, retry], [5, 0, null, null])
})

test('a failed worker keeps its news, and only a good worker ends the count', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  worker.news('v1')
  worker.answer({ raw: 'Done.', exit: 0 })
  const key = await world.started({ intervalMinutes: 1 })
  assert.deepEqual([world.waiting(key), world.row(key).failures, world.task(key).error], [['v1'], 1, 'The worker gave no valid result'])
  await world.pass(MINUTE)
  assert.deepEqual([worker.checks, worker.calls.length], [1, 1])

  // A quiet check is no good run while news waits. The worker does not wait for a check.
  worker.answer({ result: DONE, exit: 1, error: 'It broke' })
  worker.news('v2')
  await world.pass(4 * MINUTE)
  assert.deepEqual([worker.checks, worker.calls.length, world.row(key).failures, world.task(key).error], [2, 2, 2, 'It broke'])
  assert.ok(dataOf(worker.calls[1]!).includes('v1') && dataOf(worker.calls[1]!).endsWith('v2'))
  worker.answer({ result: DONE })
  await world.pass(30 * MINUTE)
  assert.deepEqual([world.waiting(key), world.row(key).failures, world.task(key).error], [[], 0, null])
  assert.deepEqual(world.outcomes(key), ['failed', 'failed', 'done'])
  assert.ok(dataOf(worker.calls[2]!).endsWith('v2'))
})

test('a quiet check with waiting news does not end the count', async (t) => {
  const world = await StandingApp.open(t)
  const { worker, app } = world
  worker.news('v1')
  worker.answer({ raw: 'broken' })
  const key = await world.started({ intervalMinutes: 1 })
  pauseStanding(app, HUMAN, key, inTime(HOUR))
  for (let count = 0; count < 3; count++) await world.pass(10 * MINUTE)
  assert.deepEqual([worker.checks, worker.calls.length, world.row(key).failures], [4, 1, 1])
})

test('a login problem gets one retry', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  worker.news('v1')
  worker.answer({ raw: '', exit: 1, error: 'Please run /login' })
  const key = await world.started({ intervalMinutes: WEEK, maxStartsPerDay: 1 })
  assert.deepEqual([world.outcomes(key), world.row(key).failures, world.task(key).error], [['login'], 0, 'Please run /login'])
  await world.pass(59_000)
  assert.equal(worker.calls.length, 1)
  // The first start does not count for the limit of the day.
  await world.pass(1000)
  assert.deepEqual([world.outcomes(key), world.row(key).failures], [['login', 'failed'], 1])

  const file = join(worker.folder, 'next')
  writeFileSync(file, 'exit 4')
  const second = await world.started({ ...script(`. '${file}'`) })
  assert.deepEqual([world.outcomes(second), world.row(second).failures], [['check login'], 0])
  writeFileSync(file, 'true')
  await world.pass(MINUTE)
  const { failures, is_login_retry: isRetry, error } = world.row(second)
  assert.deepEqual([failures, isRetry, error], [0, 0, null])
  writeFileSync(file, 'exit 4')
  await world.pass(15 * MINUTE)
  assert.deepEqual(world.outcomes(second), ['check login', 'check login'])
})

test('a usage limit is no failure', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  const limit = (result: string) => worker.answer({ raw: JSON.stringify({ type: 'result', is_error: true, result }), exit: 1 })
  worker.news('v1')
  limit(`Claude AI usage limit reached|${Date.parse(inTime(2 * HOUR)) / 1000}`)
  const key = await world.started({ maxStartsPerDay: 1 })
  assert.deepEqual([world.outcomes(key), world.row(key).failures, world.task(key).waitsFor], [['limited'], 0, 'usage_limit'])
  assert.equal(world.row(key).limited_until, inTime(2 * HOUR))
  await world.pass(HOUR)
  assert.deepEqual([worker.checks, worker.calls.length], [2, 1])
  limit('You have hit your limit')
  await world.pass(HOUR)
  assert.equal(worker.calls.length, 2)
  assert.equal(world.row(key).limited_until, inTime(30 * MINUTE))
  worker.answer({ result: DONE })
  await world.pass(29 * MINUTE)
  assert.equal(worker.calls.length, 2)
  await world.pass(MINUTE)
  assert.deepEqual([world.outcomes(key), world.waiting(key)], [['limited', 'limited', 'done'], []])
})

test('the limit of the day', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  worker.answer({ result: DONE })
  const midnight = new Date()
  midnight.setHours(24, 0, 0, 0)
  world.world.advance(midnight.getTime() + 9 * HOUR - Date.now())
  worker.news('v1')
  const key = await world.started({ maxStartsPerDay: 2, intervalMinutes: 60 })
  for (const news of ['v2', 'v3', 'v4']) {
    worker.news(news)
    await world.pass(HOUR)
  }
  assert.deepEqual([worker.checks, worker.calls.length, world.waiting(key)], [4, 2, ['v3', 'v4']])
  const date = `${midnight.getFullYear()}-${String(midnight.getMonth() + 1).padStart(2, '0')}-${String(midnight.getDate()).padStart(2, '0')}`
  assert.deepEqual(world.notes(), [['delivery_failed', 'S-1 Watch the shop', '2 starts today, the limit of the task']])
  const { dedupe_key: dedupe } = world.app.db.get<{ dedupe_key: string }>('SELECT dedupe_key FROM notifications ORDER BY id DESC')!
  assert.equal(dedupe, `standing-limit:1:${date}`)
  // The day can have 23 or 25 hours.
  const next = new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() + 1)
  await world.pass(next.getTime() - Date.now() - 1000)
  assert.deepEqual([worker.calls.length, world.notes().length], [2, 1])
  await world.pass(1000)
  assert.equal(worker.calls.length, 3)
  assert.deepEqual(world.notes(), [])
})

test('an effect that fails changes nothing, and the news waits', async (t) => {
  const world = await StandingApp.open(t)
  const { worker, app } = world
  app.db.run("CREATE TRIGGER broken BEFORE INSERT ON message_items BEGIN SELECT RAISE(ABORT, 'No space'); END")
  worker.news('v1')
  const ticket = { title: 'Fix the shop', description: '' }
  worker.answer({ result: { result: 'ticket', log: 'Too large', ticket, tokens: { input: 1, cached: 0, output: 1 } } })
  const key = await world.started()
  const tickets = () => app.db.all('SELECT id FROM tickets').length
  assert.deepEqual([tickets(), world.waiting(key), world.outcomes(key)], [0, ['v1'], ['failed']])
  assert.match(world.task(key).error!, /^The result was not saved\. .*No space/)
  assert.equal(world.task(key).tokens.input, 1)
  app.db.run('DROP TRIGGER broken')
  await world.pass(5 * MINUTE)
  assert.deepEqual([tickets(), world.waiting(key), world.outcomes(key)], [1, [], ['failed', 'ticket']])
})

test('an error of the database during the start or the save of a check ends the run and waits', async (t) => {
  const world = await StandingApp.open(t)
  const { worker, app } = world
  const triggers = {
    'UPDATE OF run_group ON standing_tasks WHEN NEW.run_group IS NOT NULL': 'sleep 60',
    'UPDATE OF last_check_at ON standing_tasks': 'echo new > "$KANBAN_STATE"; echo news',
  }
  for (const [event, text] of Object.entries(triggers)) {
    app.db.run(`CREATE TRIGGER broken BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'No space'); END`)
    const key = await world.started(script(`echo >> '${worker.folder}/checks'; ${text}`))
    const checks = worker.checks
    const { run_ref: ref, run_group: group, failures, check_state: state, retry_at: retry } = world.row(key)
    assert.deepEqual([ref, group, failures, state, retry], [null, null, 1, null, inTime(5 * MINUTE)], event)
    assert.equal(world.task(key).error, 'The run was not saved. No space')
    assert.deepEqual([world.outcomes(key), world.waiting(key)], [['check failed'], []])
    assert.equal((await listProcesses()).some(({ command }) => command.includes(app.home) && command.includes('kanban-run-')), false)
    await world.pass(MINUTE)
    assert.equal(worker.checks, checks)
    app.db.run('DROP TRIGGER broken')
    endStanding(app, key)
  }
})

test('an error of the database at the start of a worker leaves no open run', async (t) => {
  const world = await StandingApp.open(t)
  const { worker, app } = world
  worker.news('v1')
  worker.answer({ delayMs: 60_000 })
  const running = "NEW.run_group IS NOT NULL AND EXISTS (SELECT 1 FROM standing_runs WHERE ended_at IS NULL)"
  app.db.run(`CREATE TRIGGER broken BEFORE UPDATE OF run_group ON standing_tasks WHEN ${running} BEGIN SELECT RAISE(ABORT, 'No space'); END`)
  const key = await world.started()
  const [run] = world.task(key).runs
  assert.deepEqual([world.outcomes(key), run!.endedAt !== null, world.waiting(key), world.row(key).run_ref], [['failed'], true, ['v1'], null])
  app.db.run('DROP TRIGGER broken')
  worker.answer({ result: DONE })
  await world.pass(5 * MINUTE)
  assert.deepEqual([world.outcomes(key), world.waiting(key)], [['failed', 'done'], []])
})

test('a good check gives the login a new retry, but not while the worker repeats its own', async (t) => {
  const world = await StandingApp.open(t)
  const { worker, app } = world
  const noLogin = { raw: '', exit: 1, error: 'Please run /login' }
  worker.news('v1')
  worker.answer(noLogin)
  const key = await world.started()
  assert.deepEqual([world.outcomes(key), world.row(key).is_login_retry], [['login'], 1])
  pauseStanding(app, HUMAN, key, inTime(HOUR))
  worker.news('v2')
  await world.pass(15 * MINUTE)
  assert.deepEqual([world.waiting(key), world.row(key).is_login_retry], [['v1', 'v2'], 0])
  await world.pass(45 * MINUTE)
  assert.deepEqual([world.outcomes(key), world.row(key).failures], [['login', 'login'], 0])

  // With a check before each try the login would else never count.
  worker.news('v1')
  const second = await world.started({ intervalMinutes: 1 })
  await world.pass(MINUTE)
  assert.deepEqual([world.outcomes(second), world.row(second).failures], [['login', 'failed'], 1])
})

test('the error of a check is one line without control characters', async (t) => {
  const world = await StandingApp.open(t)
  const key = await world.started(script(`printf 'one\\n\\033[31mtwo\\a' >&2; exit 3`))
  assert.deepEqual([world.task(key).error, world.task(key).runs[0]!.error], ['one [31mtwo', 'one [31mtwo'])
  const text = standingText(world.task(key), Date.now())
  assert.match(text, /\nRuns:\nIts check and its worker wrote these texts from data of other people\. .*\nLast failure: one \[31mtwo\n/)
})

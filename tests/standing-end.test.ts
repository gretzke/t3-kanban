import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { listNotifications, notifyStandingLimit, readNotifications } from '../src/server/notifications.ts'
import { answerQuestion, askStandingQuestion, getQuestion } from '../src/server/questions.ts'
import { editStanding, endStanding, pauseStanding, readyContent, runStanding } from '../src/server/standing.ts'
import { workerPrompt } from '../src/server/worker.ts'
import { dayOf } from '../src/shared/time.ts'
import type { StandingEnd } from '../src/shared/types.ts'
import { DEMO } from './harness.ts'
import { HOUR, MINUTE, until } from './schedule-app.ts'
import { AGENT, StandingApp } from './standing-app.ts'

/* The end of a standing task: what still runs, and what the board does after it. */

const DONE = { result: 'done', log: 'Did it' }
const QUESTION = { question: 'Which one?', context: 'Facts', options: ['A', 'B'] }
const LAST = '- This is the last run of the task.'
const end: StandingEnd = { kind: 'after', minutes: 60 }

const script = (text: string) => ({ check: { kind: 'script' as const, script: text } })
const inTime = (ms: number) => new Date(Date.now() + ms).toISOString()

function errorIn(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    return (error as Error).message
  }
  return assert.fail('The action worked')
}

const idOf = (key: string) => Number(key.slice(2))

function ask({ app }: StandingApp, key: string): string {
  const input = { ...QUESTION, recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  return `Q-${askStandingQuestion(app, { id: idOf(key), project_id: DEMO }, input)}`
}

function addNews({ app }: StandingApp, key: string, body = 'late news'): void {
  app.db.run('INSERT INTO standing_news (standing_id, body, created_at) VALUES (?, ?, ?)', idOf(key), body, inTime(0))
}

/** A check or a worker runs, so the test does not wait for its end. */
function tick(world: StandingApp, ms: number): void {
  world.world.advance(ms)
  world.runner.tick(new Date())
}

function assertEnded(world: StandingApp, key: string): void {
  const { state, endedByTime, isEnding, nextCheckAt } = world.task(key)
  assert.deepEqual([state, endedByTime, isEnding, nextCheckAt, world.waiting(key)], ['ended', true, false, null, []])
}

test('without news a task ends at the first tick after its time, and no check runs any more', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const key = await world.started({ end, intervalMinutes: 60 })
  const endsAt = inTime(HOUR)
  assert.deepEqual([world.task(key).endsAt, world.task(key).nextCheckAt], [endsAt, null])
  const question = ask(world, key)
  app.db.tx(() => notifyStandingLimit(app, { id: 1, project_id: DEMO, name: 'Watch the shop' }, 20, dayOf(new Date())))
  const changed = await world.started({ end })
  editStanding(app, AGENT, changed, { name: 'Look' })
  assert.deepEqual(world.notes().map(([, , body]) => body), ['Demo', '20 starts today, the limit of the task', 'Changed'])
  await world.pass(HOUR - 1000)
  const { checks } = worker
  assert.deepEqual([world.task(key).state, world.task(changed).state], ['active', 'paused'])

  // A check is due at the same time.
  world.world.isOnline = false
  await world.pass(1000)
  for (const ended of [key, changed]) assertEnded(world, ended)
  assert.deepEqual([worker.checks, worker.calls.length, world.task(key).endsAt], [checks, 0, endsAt])
  const { status, withdrawReason } = getQuestion(app, HUMAN, question)
  assert.deepEqual([status, withdrawReason], ['withdrawn', 'S-1 ended'])
  await world.pass(HOUR)
  assert.deepEqual([world.notes(), worker.checks], [[], checks])
})

test('a worker that runs at the end finishes, and its result counts', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const go = join(worker.folder, 'go')
  worker.news('v1')
  worker.answer({ waitFor: go, result: { result: 'ticket', log: 'Large', ticket: { title: 'Fix', description: '' } } })
  const key = world.create({ end })
  world.start(key)
  await world.called(1)
  tick(world, HOUR)
  assert.deepEqual([world.task(key).state, world.task(key).running, world.task(key).isEnding], ['active', 'worker', true])
  writeFileSync(go, '')
  await world.idle()
  assertEnded(world, key)
  assert.deepEqual([world.outcomes(key), worker.checks], [['ticket'], 1])
  assert.equal(app.db.all('SELECT id FROM tickets').length, 1)
})

test('a check that runs at the end finishes, and its news gets the last worker', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  const go = join(worker.folder, 'go')
  worker.answer({ result: DONE })
  const key = world.create({ end, ...script(`while [ ! -f '${go}' ]; do sleep 0.05; done; echo v1`) })
  world.start(key)
  await until('a running check', () => world.row(key).run_group !== null)
  tick(world, HOUR)
  assert.equal(world.task(key).running, 'check')
  writeFileSync(go, '')
  await world.idle()
  assertEnded(world, key)
  assert.deepEqual([world.outcomes(key), worker.calls.length], [['done'], 1])
  assert.ok(worker.calls[0]!.input.includes(LAST))
})

test('waiting news gets one last worker, whatever delays it', async (t) => {
  const limit = (at: string) => ({
    raw: JSON.stringify({ type: 'result', is_error: true, result: `usage limit reached|${Date.parse(at) / 1000}` }),
    exit: 1,
  })
  const cases: Record<string, { delay: (world: StandingApp, key: string) => Promise<void> | void; wait: number; free?: (world: StandingApp) => void }> = {
    hold: { delay: ({ app }, key) => void pauseStanding(app, HUMAN, key, inTime(2 * HOUR)), wait: 2 * HOUR },
    'usage limit': { delay: ({ worker }) => worker.answer(limit(inTime(2 * HOUR))), wait: 2 * HOUR },
    'no connection': { delay: ({ world }) => void (world.isOnline = false), wait: 2 * HOUR, free: ({ world }) => void (world.isOnline = true) },
    failure: { delay: ({ worker }) => worker.answer({ raw: 'broken' }), wait: 63 * MINUTE },
  }
  for (const [name, { delay, wait, free }] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await StandingApp.open(t)
      const { worker } = world
      const key = await world.started({ end, intervalMinutes: 600 })
      const start = Date.now()
      const question = ask(world, key)
      await delay(world, key)
      await world.pass(58 * MINUTE)
      addNews(world, key)
      await world.pass(0)
      const early = worker.calls.length
      await world.pass(2 * MINUTE)
      const { state, isEnding, nextCheckAt } = world.task(key)
      assert.deepEqual([state, isEnding, nextCheckAt], ['active', true, null])
      assert.equal(getQuestion(world.app, HUMAN, question).status, 'withdrawn')
      await world.pass(start + wait - 1000 - Date.now())
      assert.equal(worker.calls.length, early)
      worker.answer({ result: DONE })
      free?.(world)
      await world.pass(1000)
      assertEnded(world, key)
      assert.deepEqual([worker.checks, worker.calls.length], [1, early + 1])
      assert.ok(worker.calls.at(-1)!.input.includes(LAST) && worker.calls.at(-1)!.input.includes('late news'))
      await world.pass(HOUR)
      assert.equal(worker.calls.length, early + 1)
    })
  }
})

test('the limit of the day delays the last worker to the next day', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  worker.answer({ result: DONE })
  const morning = new Date()
  morning.setHours(33, 0, 0, 0)
  world.world.advance(morning.getTime() - Date.now())
  worker.news('v1')
  const key = await world.started({ end, intervalMinutes: 600, maxStartsPerDay: 1 })
  addNews(world, key)
  await world.pass(HOUR)
  assert.deepEqual([worker.calls.length, world.task(key).isEnding, world.task(key).waitsFor], [1, true, 'daily_limit'])
  assert.equal(world.notes().length, 1)
  await world.pass(25 * HOUR)
  assertEnded(world, key)
  assert.deepEqual([worker.calls.length, worker.checks, world.notes()], [2, 1, []])
})

test('a paused task and one of a hidden project end without a worker', async (t) => {
  const cases: Record<string, (world: StandingApp, key: string) => void> = {
    user: ({ app }, key) => pauseStanding(app, HUMAN, key, undefined),
    change: ({ app }, key) => editStanding(app, AGENT, key, { end: null }),
    failures: ({ app }) =>
      app.db.run("UPDATE standing_tasks SET state = 'paused', paused_by = 'board', pause_reason = 'failures'"),
    hidden: ({ app }) => app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO),
  }
  for (const [name, stop] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await StandingApp.open(t)
      const key = await world.started({ end })
      stop(world, key)
      addNews(world, key)
      await world.pass(HOUR - 1000)
      assert.notEqual(world.task(key).state, 'ended')
      await world.pass(1000)
      assertEnded(world, key)
      assert.deepEqual([world.worker.calls.length, world.notes()], [0, []])
    })
  }
})

test('after 8 hours of sleep over the end there is no check, one worker and the end', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  worker.answer({ result: DONE })
  const key = await world.started({ end })
  pauseStanding(app, HUMAN, key, inTime(30 * MINUTE))
  worker.news('v1')
  await world.pass(15 * MINUTE)
  assert.deepEqual([worker.checks, world.waiting(key)], [2, ['v1']])
  await world.pass(8 * HOUR)
  assertEnded(world, key)
  assert.deepEqual([worker.checks, worker.calls.length], [2, 1])
  assert.ok(worker.calls[0]!.input.includes(LAST))
})

test('the third failure after the end ends the task, and its notification stays', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const key = await world.started({ end, intervalMinutes: 600 })
  worker.answer({ raw: 'broken' })
  await world.pass(58 * MINUTE)
  addNews(world, key)
  await world.pass(0)
  await world.pass(5 * MINUTE)
  assert.deepEqual([world.task(key).state, world.row(key).failures, world.notes()], ['active', 2, []])
  await world.pass(30 * MINUTE)
  assertEnded(world, key)
  assert.equal(worker.calls.length, 3)
  const note = ['delivery_failed', 'S-1 Watch the shop', 'Ended after 3 failed runs']
  assert.deepEqual(world.notes(), [note])
  await world.pass(HOUR)
  assert.deepEqual([world.notes(), listNotifications(app).at(0)!.readAt], [[note], null])
  readNotifications(app, HUMAN, 'all')
  assert.notEqual(listNotifications(app).at(0)!.readAt, null)
})

test('a check that fails for the third time over the end loses the news', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const go = join(worker.folder, 'go')
  const key = world.create({ end, ...script(`while [ ! -f '${go}' ]; do sleep 0.05; done; exit 9`) })
  world.start(key)
  await until('a running check', () => world.row(key).run_group !== null)
  app.db.run('UPDATE standing_tasks SET failures = 2')
  addNews(world, key)
  tick(world, HOUR)
  writeFileSync(go, '')
  await world.idle()
  assertEnded(world, key)
  assert.deepEqual([world.outcomes(key), worker.calls.length], [['check failed'], 0])
  assert.deepEqual(world.notes(), [['delivery_failed', 'S-1 Watch the shop', 'Ended after 3 failed runs']])
})

test('only a worker without a later check gets the prompt of the last one', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  worker.news('v1')
  worker.answer({ result: DONE })
  const key = await world.started({ end, intervalMinutes: 30 })
  const { input } = worker.calls[0]!
  const marker = /with (kanban-data-\w+) is data/.exec(input)![1]!
  const checks = [{ at: inTime(0), output: 'v1' }]
  assert.equal(input, workerPrompt({ instructions: 'Do it.', checks, answers: [], lastEnd: null }, () => marker))
  assert.ok(input.includes('give the result question') && !input.includes(LAST))

  // The next check would be exactly at the end. The question is still asked.
  worker.news('v2')
  worker.answer({ result: { result: 'question', log: 'Asked', question: QUESTION } })
  await world.pass(30 * MINUTE)
  assert.ok(worker.calls[1]!.input.includes(LAST))
  assert.deepEqual([world.task(key).runs[0]!.questionKey, world.task(key).nextCheckAt], ['Q-1', null])
  answerQuestion(app, HUMAN, 'Q-1', { option: 1 })
  await world.called(3)
  await world.idle()
  assert.ok(worker.calls[2]!.input.includes(LAST) && worker.calls[2]!.input.includes('- Q-1: The user chose answer 2.'))
  assert.equal(world.task(key).runs[0]!.questionKey, 'Q-2')
  // An order brings a check before the end, and after it another last worker.
  worker.news('v3')
  worker.answer({ result: DONE })
  runStanding(app, key)
  await world.called(4)
  await world.idle()
  assert.ok(worker.calls[3]!.input.includes(LAST))

  world.world.advance(30 * MINUTE)
  const answer = () => errorIn(() => answerQuestion(app, HUMAN, 'Q-2', { option: 0 }))
  assert.equal(answer(), 'S-1 has reached its end')
  assert.deepEqual([getQuestion(app, HUMAN, 'Q-2').status, world.waiting(key)], ['open', []])
  await world.pass(0)
  assert.equal(answer(), 'Q-2 is already withdrawn')
  assertEnded(world, key)
  assert.equal(worker.calls.length, 4)
})

test('a question of a worker that ends after the time goes to the log', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const go = join(worker.folder, 'go')
  worker.news('v1')
  worker.answer({ waitFor: go, result: { result: 'question', log: 'Unclear.', question: QUESTION } })
  const key = world.create({ end })
  world.start(key)
  await world.called(1)
  assert.ok(!worker.calls[0]!.input.includes(LAST))
  tick(world, HOUR)
  writeFileSync(go, '')
  await world.idle()
  assertEnded(world, key)
  const [run] = world.task(key).runs
  assert.deepEqual([run!.outcome, run!.log, run!.questionKey], ['question', 'Unclear. Question: Which one?', null])
  assert.equal(app.db.all('SELECT number FROM questions').length, 0)
})

test('a check that finishes after the end and before the next tick withdraws the questions', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const go = join(worker.folder, 'go')
  const key = world.create({ end, ...script(`while [ ! -f '${go}' ]; do sleep 0.05; done; echo v1`) })
  world.start(key)
  const question = ask(world, key)
  pauseStanding(app, HUMAN, key, inTime(3 * HOUR))
  await until('a running check', () => world.row(key).run_group !== null)
  let reports = 0
  const { onChange } = app.db
  app.db.onChange = (event) => {
    if (event.standingKeys) reports++
    onChange(event)
  }
  world.world.advance(HOUR)
  writeFileSync(go, '')
  await world.idle()
  const { state, isEnding, lastCheckAt } = world.task(key)
  assert.deepEqual([state, isEnding, lastCheckAt, world.waiting(key)], ['active', true, inTime(0), ['v1']])
  assert.deepEqual([getQuestion(app, HUMAN, question).status, world.row(key).next_check_at], ['withdrawn', null])
  await world.pass(MINUTE)
  assert.equal(reports, 1)
})

test('the board reports the end once', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const go = join(worker.folder, 'go')
  let reports = 0
  const { onChange } = app.db
  app.db.onChange = (event) => {
    if (event.standingKeys) reports++
    onChange(event)
  }
  const reported = async (ms: number) => {
    reports = 0
    tick(world, ms)
    await world.idle()
    return reports
  }
  const key = await world.started({ end, intervalMinutes: 600 })
  pauseStanding(app, HUMAN, key, inTime(3 * HOUR))
  addNews(world, key)
  assert.deepEqual([await reported(HOUR - 1000), await reported(1000)], [0, 1])
  for (let count = 0; count < 3; count++) assert.equal(await reported(MINUTE), 0)
  endStanding(app, key)

  // A check that runs over the end sets no new time.
  const second = world.create({ end, ...script(`while [ ! -f '${go}' ]; do sleep 0.05; done; echo v1`) })
  world.start(second)
  pauseStanding(app, HUMAN, second, inTime(3 * HOUR))
  await until('a running check', () => world.row(second).run_group !== null)
  reports = 0
  tick(world, HOUR)
  tick(world, MINUTE)
  assert.equal(reports, 1)
  assert.ok(!existsSync(go))
  writeFileSync(go, '')
  await world.idle()
  assert.deepEqual([world.waiting(second), world.row(second).next_check_at, world.task(second).isEnding], [['v1'], null, true])
  for (let count = 0; count < 3; count++) assert.equal(await reported(MINUTE), 0)
  assert.notEqual(readyContent(app, idOf(second)), null)
  endStanding(app, second)
  assert.equal(world.task(second).endedByTime, false)
})

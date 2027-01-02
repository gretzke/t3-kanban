import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HUMAN, type App } from '../src/server/app.ts'
import { setSettings } from '../src/server/archive.ts'
import { openDatabase } from '../src/server/db.ts'
import { getSettings } from '../src/server/settings.ts'
import { checkTokenSaver } from '../src/server/token-saver.ts'
import { loadTokenSaver, tokenSaverLevel, tokenSaverState } from '../src/server/token-saver-state.ts'
import type { SettingsView, TokenSaver } from '../src/shared/types.ts'
import { AreaApp } from './area-app.ts'
import { runCli } from './cli-runner.ts'
import { DISPATCHER, replaceDispatcher } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, GARDEN } from './harness.ts'
import { HOUR, MINUTE } from './schedule-app.ts'

const defaults = { aheadOn: 10, aheadOff: 5, urgentLeft: 15 }
const week = 168 * HOUR
const at = (offset: number) => new Date(Date.now() + offset).toISOString()
const secret = /private@example.org|invented-token/
const failed = { unavailable: { reason: 'probeFailed', message: 'invented-token' } }

function cache(home: string, id: string, limits: object, enabled = true) {
  const folder = join(home, 'caches')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, id + '.json'), JSON.stringify({
    instanceId: id, driver: 'codex', displayName: 'Account ' + id, enabled,
    auth: { email: 'private@example.org', token: 'invented-token' }, usageLimits: limits,
  }))
}

function weekly(home: string, used: number, id = 'a', remaining = week / 2) {
  cache(home, id, { checkedAt: at(0), windows: [{ kind: 'weekly', usedPercent: used, resetsAt: at(remaining) }] })
}

test('the two thresholds have separate memory, also when the reset time moves', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3 } = board
  t3.agents.addRun('main', { status: 'running', account: 'a' })
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  const check = (used: number, remaining = week / 2) => {
    board.pass(5)
    weekly(app.home, used, 'a', remaining)
    checkTokenSaver(app, new Date())
    return tokenSaverLevel(app, board.area(null))
  }
  assert.equal(check(60), 'off')
  assert.equal(check(60.01), 'on')
  for (const used of [60, 59, 61, 58, 56]) assert.equal(check(used, week / 2 + 3 * MINUTE), 'on')
  assert.equal(board.messages.length, 1)
  assert.equal(check(55), 'off')
  assert.equal(check(61), 'on')
  assert.equal(check(8, week), 'off')
  assert.equal(check(85, HOUR), 'off')
  assert.equal(check(86, HOUR), 'urgent')
  for (const used of [85, 84, 86, 85]) assert.equal(check(used, HOUR), 'urgent')
  assert.equal(check(83, HOUR), 'off')
  assert.equal(check(95), 'urgent')
  assert.equal(check(83), 'on')
  await board.deliver()
  assert.equal(board.world.sends, 0)
})

test('parameter changes use saved values and reset only the affected rule', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3 } = board
  t3.agents.addRun('main', { status: 'running', account: 'a' })
  weekly(app.home, 65)
  const edit = (parameters: typeof defaults) => {
    setSettings(app, HUMAN, { tokenSaverAuto: parameters })
    return tokenSaverLevel(app, board.area(null))
  }
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  weekly(app.home, 58)
  board.pass(5)
  checkTokenSaver(app, new Date())
  weekly(app.home, 99)
  board.pass(1)
  const last = loadTokenSaver(app)!.readAt
  assert.equal(edit({ ...defaults, urgentLeft: 10 }), 'on')
  assert.equal(edit({ ...defaults, aheadOn: 12 }), 'off')
  assert.equal(edit({ ...defaults, aheadOn: 7 }), 'on')
  assert.equal(loadTokenSaver(app)!.readAt, last)
  board.pass(5)
  checkTokenSaver(app, new Date())
  weekly(app.home, 84)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(edit({ ...defaults, aheadOff: 4 }), 'urgent')
  cache(app.home, 'a', failed)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(edit({ ...defaults, urgentLeft: 0 }), 'urgent')
  await board.deliver()
})

test('a returning account uses the thresholds from its own last reading', async (t) => {
  const board = await AreaApp.open(t, [null, 'Web'])
  const { app, t3 } = board
  t3.agents.addRun('main', { status: 'running', account: 'a' })
  t3.agents.addRun('web', { status: 'running', account: 'b' })
  weekly(app.home, 99, 'a', HOUR)
  weekly(app.home, 65, 'b')
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  cache(app.home, 'a', failed)
  weekly(app.home, 58, 'b')
  board.pass(5)
  checkTokenSaver(app, new Date())
  setSettings(app, HUMAN, { tokenSaverAuto: { ...defaults, urgentLeft: 0 } })
  assert.equal(tokenSaverLevel(app, board.area(null)), 'urgent')
  assert.equal(tokenSaverLevel(app, board.area('Web')), 'on')
  weekly(app.home, 99, 'a', HOUR)
  cache(app.home, 'b', failed)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(tokenSaverLevel(app, board.area(null)), 'off')
  setSettings(app, HUMAN, { tokenSaverAuto: { ...defaults, aheadOn: 20, urgentLeft: 0 } })
  assert.equal(tokenSaverLevel(app, board.area('Web')), 'on')
  weekly(app.home, 58, 'b')
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(tokenSaverLevel(app, board.area('Web')), 'off')
  await board.deliver()
})

test('the first unchanged read after a parameter edit publishes no settings event', async (t) => {
  const board = await AreaApp.open(t, [])
  const { app } = board
  weekly(app.home, 65)
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  setSettings(app, HUMAN, { tokenSaverAuto: { ...defaults, urgentLeft: 10 } })
  const events: string[] = []
  app.db.onChange = ({ topics }) => events.push(...topics)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(loadTokenSaver(app)!.readAt, at(0))
  assert.deepEqual(events, [])
})

test('missing limits keep the saved mode through restart until reset, then expire', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3, world } = board
  t3.agents.addRun('main', { status: 'running', account: 'a' })
  const state = () => tokenSaverState(app, new Date())
  cache(app.home, 'a', failed)
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  assert.equal(state().isOn, false)
  assert.equal(state().accounts[0]!.used, null)
  weekly(app.home, 98, 'a', HOUR)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(state().isOn, true)
  await board.deliver()
  cache(app.home, 'a', { checkedAt: at(-25 * HOUR), windows: [{ kind: 'monthly' }] })
  board.pass(5)
  checkTokenSaver(app, new Date())
  const missing = state().accounts[0]!
  assert.equal(missing.status, 'missing')
  assert.equal(missing.used, 98)
  assert.equal(missing.left, 2)
  assert.equal(state().isOn, true)
  app.db.close()
  app.db = await openDatabase(app.home)
  world.restart()
  writeFileSync(join(app.config.t3Caches, 'a.json'), 'broken')
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(state().isOn, true)
  board.pass(50)
  checkTokenSaver(app, new Date())
  assert.equal(state().isOn, false)
  assert.equal(state().accounts[0]!.used, null)
  world.advance(9 * 24 * HOUR)
  checkTokenSaver(app, new Date())
  assert.deepEqual(state().accounts, [])
  await board.deliver()
})

test('the read interval holds after restart and applies only to Auto', async (t) => {
  const board = await AreaApp.open(t, [])
  const { app } = board
  weekly(app.home, 65)
  let reads = 0
  const folder = app.config.t3Caches
  Object.defineProperty(app.config, 't3Caches', { get() { reads++; return folder } })
  checkTokenSaver(app, new Date())
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  checkTokenSaver(app, new Date())
  assert.equal(reads, 0)
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  assert.equal(reads, 1)
  const events: string[] = []
  app.db.onChange = ({ topics }) => events.push(...topics)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(reads, 2)
  assert.deepEqual(events, [])
  app.db.close()
  app.db = await openDatabase(app.home)
  board.world.restart()
  weekly(app.home, 99)
  board.pass(4)
  checkTokenSaver(app, new Date())
  assert.equal(reads, 2)
  assert.equal(tokenSaverState(app, new Date()).accounts[0]!.used, 65)
  board.pass(1)
  checkTokenSaver(app, new Date())
  assert.equal(reads, 3)
  checkTokenSaver(app, new Date(Date.now() - HOUR))
  assert.equal(reads, 4)
  setSettings(app, HUMAN, { tokenSaver: 'off' })
  assert.equal(loadTokenSaver(app), null)
})

test('each chat counts its own recent and active runs through nested agents, even archived ones', async (t) => {
  const board = await AreaApp.open(t, [null, 'Api'])
  const { app, t3 } = board
  t3.addAgentThread({ id: 'web', parent: 'main', projectId: DEMO })
  board.register('Web')
  board.addDispatcher('Web')
  t3.agents.addRun('main', { status: 'completed', completedAt: at(-24 * HOUR), account: 'b' })
  t3.agents.addRun('main', { status: 'completed', completedAt: at(-24 * HOUR - 1), account: 'a' })
  t3.agents.addRun('main', { status: 'running' })
  t3.agents.add({ id: 'fork', parent: 'main', relationship: 'fork' })
  t3.agents.addRun('fork', { status: 'running', account: 'a' })
  t3.agents.add({ id: 'worker', parent: 'web-d' })
  t3.agents.addRun('worker', { status: 'completed', completedAt: at(-HOUR), account: 'a' })
  board.end('worker')
  for (const account of ['a', 'b']) t3.agents.addRun('api', { status: 'running', account })
  weekly(app.home, 95)
  weekly(app.home, 12, 'b')
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  assert.deepEqual(loadTokenSaver(app)!.parts.map(({ accounts }) => accounts), [['b'], ['a', 'b'], ['a']])
  assert.equal(tokenSaverLevel(app, board.area(null)), 'off')
  assert.equal(tokenSaverLevel(app, board.area('Web')), 'urgent')
  assert.equal(tokenSaverLevel(app, board.area('Api')), 'urgent')
  await board.deliver()
  const file = t3.t3Database
  renameSync(file, file + '.away')
  weekly(app.home, 70)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(tokenSaverLevel(app, board.area('Web')), 'on')
  renameSync(file + '.away', file)
  cache(app.home, 'a', { checkedAt: at(0), windows: [{ kind: 'monthly' }] })
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(tokenSaverState(app, new Date()).isOn, false)
  assert.equal(tokenSaverState(app, new Date()).accounts[0]!.status, 'none')
  cache(app.home, 'a', {}, false)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.deepEqual(tokenSaverState(app, new Date()).accounts.map((a) => a.id), ['b'])
  t3.agents.run('DROP INDEX orchestration_v2_projection_threads_root_thread_idx')
  assert.equal(app.t3db.accountsUsed('main', at(-24 * HOUR), []), null)
  await board.deliver()
})

test('only changed parts with busy agents get news, once per level', async (t) => {
  const board = await AreaApp.open(t)
  const { app, t3, world } = board
  for (const thread of ['main', 'web', 'api']) {
    t3.agents.addRun(thread, { status: 'completed', completedAt: at(0), account: thread === 'web' ? 'b' : 'a' })
    if (thread !== 'api') t3.agents.addRunning({ parent: thread, id: thread + '-worker' }, at(0))
  }
  weekly(app.home, 66)
  weekly(app.home, 20, 'b')
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  await board.deliver()
  assert.equal(world.sends, 1)
  assert.match(t3.messages('main')[0]!, /^Token saver mode is on for your part/)
  board.pass(5)
  checkTokenSaver(app, new Date())
  await board.deliver()
  assert.equal(world.sends, 1)
  weekly(app.home, 90)
  board.pass(5)
  checkTokenSaver(app, new Date())
  await board.deliver()
  assert.equal(world.sends, 2)
  const urgent = t3.messages('main')[1]!
  assert.match(urgent, /only urgent tickets can start/)
  assert.match(urgent, /only an urgent one\./)
  assert.match(urgent, /one ticket at a time, only urgent\./)
  weekly(app.home, 40)
  board.pass(5)
  checkTokenSaver(app, new Date())
  await board.deliver()
  assert.match(t3.messages('main')[2]!, /^Token saver mode is off for your part/)
  for (const message of t3.messages('main')) {
    assert.match(message, /The kanban board sent this message\./)
    assert.doesNotMatch(message, /The user|for the user/)
  }
  assert.doesNotMatch(JSON.stringify([world.logs, app.db.all('SELECT * FROM settings'), t3.messages('main')]), secret)
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  weekly(app.home, 66)
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  await board.deliver()
  assert.equal(t3.messages('main').length, 4)
  assert.match(t3.messages('web')[1]!, /^Token saver mode is off for your part/)
  setSettings(app, HUMAN, { tokenSaver: 'off' })
  await board.deliver()
  assert.match(t3.messages('main')[4]!, /^The user turned off/)
  assert.equal(t3.messages('web').length, 2)
})

test('a later change in one part leaves the pending news of another part alone', async (t) => {
  const board = await AreaApp.open(t, [null, 'Web'])
  const { app, t3 } = board
  for (const [thread, account] of [['main', 'a'], ['web', 'b']] as const) {
    t3.agents.addRun(thread, { status: 'running', account })
    t3.agents.addRunning({ parent: thread, id: thread + '-worker' }, at(0))
    weekly(app.home, 65, account)
  }
  setSettings(app, HUMAN, { tokenSaver: 'auto' })
  const waiting = board.messages.map(({ id }) => id)
  weekly(app.home, 90)
  board.pass(5)
  checkTokenSaver(app, new Date())
  assert.equal(board.messages.length, 2)
  assert.equal(board.messages.filter(({ id }) => waiting.includes(id)).length, 1)
  await board.deliver()
  assert.match(t3.messages('main')[0]!, /only urgent tickets can start/)
  assert.match(t3.messages('web')[0]!, /runs out too fast/)
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  assert.match(t3.messages('main')[1]!, /^The user turned on/)
  assert.equal(t3.messages('web').length, 1)
})

test('an answer about another project has the notice of the receiving chat', async (t) => {
  const board = await AreaApp.open(t, [null])
  board.world.registerChat('garden', GARDEN)
  board.t3.agents.addRun('garden', { status: 'running', account: 'a' })
  weekly(board.app.home, 95)
  setSettings(board.app, HUMAN, { tokenSaver: 'auto' })
  board.answer('garden')
  board.answer('main')
  await board.deliver()
  assert.match(board.t3.messages('garden')[0]!, /one ticket at a time, only urgent\./)
  assert.doesNotMatch(board.t3.messages('main')[0]!, /Token saver/)
})

test('the API requires the whole object and invalid stored settings use defaults', async (t) => {
  const board = await Board.create(t)
  for (const tokenSaverAuto of [
    null, {}, { aheadOn: 22 }, { ...defaults, aheadOn: 0 }, { ...defaults, aheadOff: 10 },
    { ...defaults, aheadOff: 11 }, { ...defaults, aheadOff: -1 }, { ...defaults, aheadOn: 101 },
    { ...defaults, urgentLeft: 15.5 }, { ...defaults, urgentLeft: 101 }, { ...defaults, aheadOff: '3' },
  ]) assert.equal((await board.webRaw('PUT', '/api/settings', { tokenSaverAuto })).status, 400)
  for (const tokenSaverAuto of [{ aheadOn: 1, aheadOff: 0, urgentLeft: 0 }, { aheadOn: 100, aheadOff: 99, urgentLeft: 100 }]) {
    const saved = await board.web<SettingsView>('PUT', '/api/settings', { tokenSaverAuto })
    assert.deepEqual(saved.tokenSaverAuto, tokenSaverAuto)
  }
  assert.equal((await board.agentRaw('worker', 'PUT', '/agent/token-saver', { tokenSaverAuto: defaults })).status, 405)
  const outside = await runCli(board.home, ['token-saver', '--json'])
  assert.equal(JSON.parse(outside.stdout).level, 'off')
  await board.kill()
  const db = await openDatabase(board.home)
  try {
    db.run("UPDATE settings SET value = '[]' WHERE key = 'tokenSaverAuto'")
    db.run("INSERT INTO settings (key, value) VALUES ('tokenSaverState', 'bad')")
    assert.deepEqual(getSettings({ db } as App).tokenSaverAuto, defaults)
    assert.equal(loadTokenSaver({ db } as App), null)
  } finally {
    db.close()
  }
})

test('Auto uses the caller area or the highest level, in the API and command', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  await replaceDispatcher(board, DISPATCHER)
  const { t3, home } = board
  t3.addThread({ id: 'web', projectId: DEMO, title: 'Web' })
  await board.agent('web', 'POST', '/agent/orchestrator', {
    userAsked: true, subProject: 'Web', responsibility: 'All pages', folders: [],
  })
  t3.addAgentThread({ id: 'worker', parent: 'web', projectId: DEMO })
  t3.agents.addRun(DISPATCHER, { status: 'running', account: 'a' })
  t3.agents.addRun('worker', { status: 'completed', account: 'b', completedAt: at(0) })
  weekly(home, 75)
  weekly(home, 95, 'b')
  cache(home, 'c', failed)
  cache(home, 'd', { checkedAt: at(0), windows: [{ kind: 'monthly' }] })
  const web = await board.web<SettingsView>('PUT', '/api/settings', { tokenSaver: 'auto' })
  assert.equal(web.tokenSaverState.isOn, true)
  const mode = (thread: string | null) => board.agent<TokenSaver>(thread, 'GET', '/agent/token-saver')
  assert.equal((await mode(CHAT)).level, 'on')
  assert.equal((await mode(DISPATCHER)).level, 'on')
  assert.equal((await mode('web')).level, 'urgent')
  assert.equal((await mode('worker')).level, 'urgent')
  assert.equal((await mode(null)).level, 'urgent')
  assert.equal((await mode('unknown')).level, 'urgent')
  const list = await runCli(home, ['list', '--project', GARDEN], { thread: 'worker' })
  assert.equal(list.code, 0, list.stderr)
  assert.match(list.stdout, /^Token saver mode is on: one ticket at a time, only urgent\./)
  const outside = await board.agentRaw(CHAT, 'GET', '/agent/token-saver', undefined, 'unknown')
  assert.equal(JSON.parse(outside.body.toString()).level, 'on')
  const ask = (thread: string, ...args: string[]) => runCli(home, ['token-saver', ...args], { thread })
  const text = (await ask('worker')).stdout
  assert.match(text, /^Token saver mode is on, only urgent tickets\. It is set to Auto\./)
  assert.match(text, /Weekly limits:\n- Account a: 75% used, 50% of the week elapsed, 25% left, resets .+, read .+/)
  assert.match(text, /Account c: no current value\n- Account d: no weekly limit/)
  assert.match((await ask(CHAT)).stdout, /^Token saver mode is on\. It is set to Auto\./)
  assert.equal(JSON.parse((await ask(CHAT, '--json')).stdout).level, 'on')
  const json = JSON.parse((await ask('worker', '--json')).stdout)
  assert.equal(json.level, 'urgent')
  assert.equal(json.choice, 'auto')
  assert.doesNotMatch(JSON.stringify([web, json, text, readFileSync(join(home, 'logs/server.log'), 'utf8')]), secret)
  weekly(home, 10)
  await board.kill()
  await board.start()
  assert.equal((await mode(CHAT)).level, 'on')
  renameSync(t3.t3Database, t3.t3Database + '.away')
  assert.equal((await mode(CHAT)).level, 'urgent')
  renameSync(t3.t3Database + '.away', t3.t3Database)
  await board.kill()
  const db = await openDatabase(home)
  try {
    db.run("UPDATE settings SET value = json_set(value, '$.readAt', ?) WHERE key = 'tokenSaverState'", at(-6 * MINUTE))
  } finally {
    db.close()
  }
  cache(home, 'b', failed)
  await board.start()
  assert.match((await ask('worker')).stdout, /Account b: no current value, last value: 95% used/)
  assert.equal((await mode('worker')).level, 'urgent')
  await board.web('PUT', '/api/settings', { tokenSaver: 'off' })
  await board.web('PUT', '/api/settings', { tokenSaver: 'auto' })
  assert.match((await ask(CHAT)).stdout, /^Token saver mode is off\. It is set to Auto\./)
  assert.equal(JSON.parse((await ask(CHAT, '--json')).stdout).level, 'off')
})

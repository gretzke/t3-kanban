import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { test } from 'node:test'
import { Client } from '../src/cli/client.ts'
import { COMMANDS } from '../src/cli/commands.ts'
import { HUMAN } from '../src/server/app.ts'
import { setSettings } from '../src/server/archive.ts'
import { MIGRATIONS, openDatabase, type Db } from '../src/server/db.ts'
import { startOrchestrator } from '../src/server/orchestrator.ts'
import { addWake, refreshChats } from '../src/server/outbox.ts'
import { getSettings } from '../src/server/settings.ts'
import { tokenSaverLevel } from '../src/server/token-saver-state.ts'
import type { Settings } from '../src/shared/types.ts'
import { agentIn, AreaApp } from './area-app.ts'
import { runCli } from './cli-runner.ts'
import { DispatcherApp, RENEW_COMMANDS } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, temporaryFolder, waitFor } from './harness.ts'
import { MINUTE } from './schedule-app.ts'

const NOTICE =
  'Token saver mode is on: one ticket at a time, only urgent or high. See the section "Token saver" of the skill `orchestrator`.'
const RULES = [
  'Each project runs one ticket at a time, and only an urgent or high one.',
  'Running tickets finish, but nothing new starts until only one is left.',
  'Small follow-ups go to the backlog.',
  'An urgent ticket goes first, also if running agents must pause for it at a safe point.',
]
const BULLETS = RULES.map((rule) => `- ${rule}`).join('\n')

function checkNotice(text: string, expected = true) {
  assert.match(text, /\nReference: kb-[0-9a-f]{12}$/)
  assert.equal(text.split(NOTICE).length - 1, Number(expected))
  if (expected) assert.equal(text.split('\n').at(-2), NOTICE)
}

test('only the user can change the mode, and a partial change keeps it', async (t) => {
  const board = await Board.create(t)
  const read = async () => (await board.web<Settings>('GET', '/api/settings')).tokenSaver
  const save = async (change: object) => (await board.web<Settings>('PUT', '/api/settings', change)).tokenSaver
  assert.equal(await read(), 'off')
  assert.equal(await save({ tokenSaver: 'on' }), 'on')
  assert.equal(await save({ theme: 'iris' }), 'on')
  for (const tokenSaver of ['unknown', true, null]) {
    assert.equal((await board.webRaw('PUT', '/api/settings', { tokenSaver })).status, 400)
  }
  for (const path of ['/agent/token-saver', '/agent/settings']) {
    for (const method of ['PUT', 'POST', 'PATCH']) {
      const { status } = await board.agentRaw('worker', method, path, { tokenSaver: 'off' })
      assert.ok([404, 405].includes(status), `${method} ${path} got ${status}`)
    }
  }
  assert.equal(await read(), 'on')
  assert.equal(await save({ tokenSaver: 'off' }), 'off')
})

test('an unknown saved choice is off and an agent cannot change it', async (t) => {
  const { app } = await AreaApp.open(t, [null])
  app.db.run("INSERT INTO settings (key, value) VALUES ('tokenSaver', 'unknown')")
  assert.equal(getSettings(app).tokenSaver, 'off')
  assert.equal(tokenSaverLevel(app, null), 'off')
  assert.throws(() => setSettings(app, agentIn('worker'), { tokenSaver: 'on' }), /Only the user/)
  assert.equal(tokenSaverLevel(app, null), 'off')
})

test('a switch waiting for input survives a restart and goes out once', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.agents.addRunning({ id: 'worker', parent: CHAT }, new Date().toISOString())
  board.t3.setPending(CHAT, true)
  const shows = board.t3.calls('show').length
  await board.web('PUT', '/api/settings', { tokenSaver: 'on' })
  await waitFor('the check for an open request', () => board.t3.calls('show').length > shows)
  await board.kill()
  assert.equal(board.t3.calls('send').length, 0)
  board.t3.setPending(CHAT, false)
  await board.start()
  assert.equal((await board.web<Settings>('GET', '/api/settings')).tokenSaver, 'on')
  const [message] = await board.messages(1)
  checkNotice(message!)
  assert.match(message!, /^The user turned on/)
})

test('token-saver, list and claim in text and JSON for both choices', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: 'worker', title: 'Worker', projectId: DEMO })
  const run = async (...args: string[]) => {
    const result = await runCli(board.home, args, { thread: 'worker' })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trimEnd()
  }
  for (const mode of ['off', 'on']) {
    const isOn = mode === 'on'
    const prefix = isOn ? `${NOTICE}\n\n` : ''
    await board.web('PUT', '/api/settings', { tokenSaver: mode })
    assert.equal(await run('token-saver'), `Token saver mode is ${mode}.\n\nRules while it is on:\n${BULLETS}`)
    assert.deepEqual(JSON.parse(await run('token-saver', '--json')), { isOn, choice: mode, level: mode, accounts: [], notice: isOn ? NOTICE : null, rules: RULES })
    const { key } = await board.createTicket('Example')
    assert.equal(await run('list', '--status', 'todo'), `${prefix}${key}  todo  Example`)
    const list = JSON.parse(await run('list', '--status', 'todo', '--json'))
    assert.equal(list.length, 1)
    assert.equal(list[0].key, key)
    assert.equal(await run('claim', key), `${prefix}${key}  in_progress  Example`)
    const other = await board.createTicket('Another')
    const claimed = JSON.parse(await run('claim', other.key, '--json'))
    assert.deepEqual([claimed.key, claimed.status], [other.key, 'in_progress'])
  }
  assert.equal((await runCli(board.home, ['token-saver', 'off'])).code, 2)
})

test('a failed notice request keeps the claim result, and JSON skips the request', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: 'worker', title: 'Worker', projectId: DEMO })
  const client = new Client(board.home, { thread: 'worker', project: 'DEMO' })
  const get = client.get.bind(client)
  let requests = 0
  client.get = async <T>(path: string) => {
    if (path !== '/agent/token-saver') return get<T>(path)
    requests++
    throw new Error('Unavailable')
  }
  for (const json of [false, true]) {
    const values = { text: () => undefined, list: () => [], flag: (name: string) => json && name === 'json' }
    const { key } = await board.createTicket('Example')
    const result = await COMMANDS.claim!.run({ client, args: [key], values })
    assert.equal(result.text, `${key}  in_progress  Example`)
    assert.equal((await board.ticket(key)).status, 'in_progress')
    assert.equal(requests, 1)
    if (json) await COMMANDS.list!.run({ client, args: [], values })
    assert.equal(requests, 1)
  }
})

test('tickets and answers give the notice only to chats and dispatchers while on', async (t) => {
  const board = await AreaApp.open(t, [null, 'Web'])
  board.addDispatcher('Web')
  board.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  board.create(null)
  await board.deliver()
  checkNotice(board.t3.messages('main')[0]!, false)
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  board.create(null)
  board.create('Web')
  board.answer('main')
  board.answer('worker')
  await board.deliver()
  const main = board.t3.messages('main').slice(1)
  assert.equal(main.length, 2)
  assert.match(main.join('\n'), /Tickets in Todo:/)
  assert.match(main.join('\n'), /Which color\?/)
  for (const message of main) checkNotice(message)
  const ticket = board.t3.messages('web-d')[0]!
  assert.match(ticket, /Tickets in Todo:/)
  checkNotice(ticket)
  checkNotice(board.t3.messages('worker')[0]!, false)
})

test('a dispatcher gets the notice after /clear and never inside the command', async (t) => {
  const dispatcher = await DispatcherApp.open(t, 'claudeAgent')
  setSettings(dispatcher.world.app, HUMAN, { tokenSaver: 'on' })
  dispatcher.handOver()
  await dispatcher.world.deliver()
  const [clear, wake] = dispatcher.messages()
  assert.match(clear!, RENEW_COMMANDS.claudeAgent)
  checkNotice(wake!)
})

test('the first messages of an ordered chat and a chat for a due ticket include the notice', async (t) => {
  const board = await AreaApp.open(t, [])
  board.t3.allowStart()
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  startOrchestrator(board.app, HUMAN, DEMO, board.id('Web'))
  await board.run()
  board.world.scheduled('Due soon')
  await board.run(MINUTE)
  await board.run(MINUTE)
  assert.equal(board.world.starts, 2)
  for (const part of ['Web', null] as const) checkNotice(board.t3.messages(board.area(part).chat!)[0]!)
})

test('only parts with busy agents at delivery get the switch, once per part', async (t) => {
  const board = await AreaApp.open(t)
  const { app, t3, world } = board
  board.addDispatcher(null)
  board.addDispatcher('Api')
  for (const id of ['api-d', 'buffer-of-api-d']) t3.agents.addRun(id, { status: 'running' })
  const run = t3.agents.addRunning({ id: 'old', parent: 'web' }, world.now())
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  t3.agents.endRun(run, world.now())
  t3.agents.addRunning({ id: 'one', parent: 'main-d' }, world.now())
  t3.agents.addRunning({ id: 'two', parent: 'main' }, world.now())
  await board.deliver()
  assert.deepEqual(t3.calls('send').map((args) => args[2]), ['main-d'])
  assert.deepEqual(t3.calls('show').map((args) => args[2]), ['main-d'])
  const message = t3.messages('main-d')[0]!
  checkNotice(message)
  assert.ok(message.startsWith(`The user turned on the token saver mode on the kanban board. It applies to all projects.\n\n${BULLETS}\n\nThe kanban board sent this message for the user.\n`))
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  assert.equal(world.sends, 1)
  t3.agents.addRunning({ id: 'third', parent: 'web' }, world.now())
  setSettings(app, HUMAN, { tokenSaver: 'off' })
  await board.deliver()
  assert.deepEqual(t3.calls('send').map((args) => args[2]).sort(), ['main-d', 'main-d', 'web'])
  for (const thread of ['main-d', 'web']) {
    const off = t3.messages(thread).at(-1)!
    assert.ok(off.startsWith('The user turned off the token saver mode on the kanban board. It applied to all projects. Start tickets again as usual.\n\n'))
    checkNotice(off, false)
  }
})

test('a dispatcher registration between two switches does not shorten the quiet time', async (t) => {
  const board = await AreaApp.open(t, [null])
  board.app.config.timing.quietMs = 1000
  board.t3.agents.addRunning({ id: 'worker', parent: 'main' }, board.world.now())
  const start = Date.now()
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  board.addDispatcher(null)
  await board.deliver()
  assert.equal(board.world.sends, 0)
  board.world.advance(start + 500 - Date.now())
  setSettings(board.app, HUMAN, { tokenSaver: 'off' })
  board.world.advance(500)
  await board.deliver()
  assert.equal(board.world.sends, 0)
  board.world.advance(start + 1500 - Date.now())
  await board.deliver()
  assert.equal(board.world.sends, 1)
  assert.match(board.t3.messages('main-d')[0]!, /^The user turned off/)
})

test('a cancelled newer switch supersedes a failed attempt even if work resumes', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3, world } = board
  const run = t3.agents.addRunning({ id: 'worker', parent: 'main' }, world.now())
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  await board.failSend()
  assert.equal(world.sends, 1)
  t3.agents.endRun(run, world.now())
  setSettings(app, HUMAN, { tokenSaver: 'off' })
  // The newer switch was cancelled before the worker got to check the earlier attempt.
  app.db.run("UPDATE messages SET state = 'cancelled' WHERE news = 'token_saver' AND first_attempt_at IS NULL")
  assert.equal(board.messages.length, 1)
  t3.agents.addRunning({ id: 'second', parent: 'main' }, world.now())
  board.pass()
  await board.deliver()
  assert.equal(world.sends, 1)
  assert.deepEqual(board.messages, [])
})

test('with the watch off the switch is cancelled without a call to T3', async (t) => {
  const board = await AreaApp.open(t, [null])
  board.t3.agents.addRunning({ id: 'worker', parent: 'main' }, board.world.now())
  board.app.agentWatch.isOff = true
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  assert.deepEqual(board.messages, [])
  assert.deepEqual(board.t3.calls('show'), [])
  assert.equal(board.world.sends, 0)
})

test('a settled chat gets its pending switch when reopened within 24 hours', async (t) => {
  const board = await AreaApp.open(t, [null])
  board.t3.agents.addRunning({ id: 'worker', parent: 'main' }, board.world.now())
  board.settle('main')
  refreshChats(board.app)
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  board.pass(23 * 60)
  await board.deliver()
  assert.deepEqual(board.messages.map(({ state }) => state), ['pending'])
  assert.equal(board.world.sends, 0)
  board.settle('main', false)
  await board.deliver()
  assert.equal(board.world.sends, 1)
  checkNotice(board.t3.messages('main')[0]!)
})

test('a switch expires after 24 hours even while a wake blocks its dispatcher', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3, world } = board
  board.addDispatcher(null)
  t3.agents.addRunning({ id: 'worker', parent: 'main-d' }, world.now())
  world.isOnline = false
  app.db.tx(() => addWake(app, board.area(null), 'main-d', 'renewed', null))
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  assert.deepEqual(board.messages.map(({ news, state }) => [news, state]), [['wake', 'pending'], ['token_saver', 'pending']])
  board.pass(24 * 60)
  await board.deliver()
  assert.deepEqual(board.messages.map(({ news, state }) => [news, state]), [['wake', 'pending']])
  assert.equal(world.sends, 0)
})

test('a temporary failure to read agents delays the switch until the database is back', async (t) => {
  const board = await AreaApp.open(t, [null])
  const { app, t3, world } = board
  t3.agents.addRunning({ id: 'worker', parent: 'main' }, world.now())
  setSettings(app, HUMAN, { tokenSaver: 'on' })
  const file = t3.t3Database
  renameSync(file, `${file}.away`)
  try {
    await board.deliver()
    assert.equal(app.agentWatch.isOff, false)
    assert.equal(world.sends, 0)
    const row = app.db.get<{ error: string }>("SELECT error FROM messages WHERE news = 'token_saver' AND state = 'pending'")
    assert.equal(row?.error, 'The T3 Code database cannot be read')
  } finally {
    renameSync(`${file}.away`, file)
  }
  world.advance(app.config.timing.inputRetryMs)
  await board.deliver()
  assert.equal(world.sends, 1)
  checkNotice(t3.messages('main')[0]!)
})

test('a busy chat gets the switch after its request closes, a long settled chat misses it', async (t) => {
  const board = await AreaApp.open(t, [null, 'Web'])
  for (const parent of ['main', 'web']) board.t3.agents.addRunning({ id: parent + '-worker', parent }, board.world.now())
  board.wait('main')
  board.settle('web')
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  await board.deliver()
  assert.equal(board.world.sends, 0)
  board.wait('main', false)
  await board.deliver()
  checkNotice(board.t3.messages('main')[0]!)
  board.pass(24 * 60)
  await board.deliver()
  assert.equal(board.messages.length, 1)
  board.settle('web', false)
  await board.deliver()
  assert.equal(board.world.sends, 1)
  assert.equal(board.messages.length, 1)
})

test('a removed chat, a deleted part and a hidden project get no switch', async (t) => {
  const board = await AreaApp.open(t)
  for (const parent of ['main', 'web', 'api']) board.t3.agents.addRunning({ id: parent + '-worker', parent }, board.world.now())
  setSettings(board.app, HUMAN, { tokenSaver: 'on' })
  board.register('Web', null)
  board.delete('Api')
  board.app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)
  await board.deliver()
  assert.equal(board.world.sends, 0)
  assert.deepEqual(board.messages.filter(({ news }) => news === 'token_saver'), [])
  setSettings(board.app, HUMAN, { tokenSaver: 'off' })
  assert.deepEqual(board.messages.filter(({ news }) => news === 'token_saver'), [])
})

test('the migration keeps messages and both partial indexes', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, -1))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES (?, 'Demo', '/tmp/demo', 'DEMO', '')", DEMO)
  const rows = (db: Db) => db.all('SELECT * FROM messages ORDER BY id')
  const indexes = (db: Db) => db.all("SELECT sql FROM sqlite_master WHERE name IN ('messages_wakes', 'messages_sign_ins') ORDER BY name")
  for (const news of ['wake', 'sign_in_done', 'tickets', 'sign_in']) {
    old.run(
      `INSERT INTO messages (kind, project_id, news, ref, state, next_try_at, created_at, updated_at)
       VALUES ('board', ?, ?, ?, 'sent', '', '', '')`,
      DEMO, news, `kb-${news}`,
    )
  }
  const before = rows(old)
  const definitions = indexes(old)
  assert.equal(definitions.length, 2)
  assert.throws(() => old.run("UPDATE messages SET news = 'token_saver'"), /CHECK constraint/)
  old.close()
  const db = await openDatabase(home)
  assert.deepEqual(rows(db), before)
  assert.deepEqual(indexes(db), definitions)
  assert.equal(db.run("UPDATE messages SET news = 'token_saver'"), before.length)
  db.close()
})

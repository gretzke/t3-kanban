import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HUMAN } from '../src/server/app.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { AppError } from '../src/server/errors.ts'
import { standingChanges, standingFields } from '../src/server/input.ts'
import { listNotifications } from '../src/server/notifications.ts'
import { answerQuestion, askStandingQuestion, getQuestion } from '../src/server/questions.ts'
import {
  createStanding,
  editStanding,
  endStanding,
  getStanding,
  listStanding,
  pauseStanding,
  readyContent,
  resumeStanding,
  runStanding,
  startStanding,
} from '../src/server/standing.ts'
import type { PrCheck, StandingBody, StandingDetail, StandingEnd } from '../src/shared/types.ts'
import { Board, DEMO, errorOf, GARDEN, REPO, send, temporaryFolder } from './harness.ts'
import { HOUR, until } from './schedule-app.ts'
import { AGENT, gone, StandingApp } from './standing-app.ts'

const ONLY_THE_USER = 'Only the user can start it, on the board.'

/** Runs the action and returns the text of its error. */
function errorIn(action: () => unknown, code = 'conflict'): string {
  try {
    action()
  } catch (error) {
    assert.ok(error instanceof AppError, String(error))
    assert.equal(error.code, code, error.message)
    return error.message
  }
  return assert.fail('The action worked')
}

test('a database of version 6 keeps all rows, and refuses an active task without an approved version', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 6))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  old.run(
    `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at)
     VALUES (1, 'demo', 1, 'Kept', 'todo', 0, 'human', '', '', '')`,
  )
  old.run(
    `INSERT INTO questions (number, project_id, thread_id, ticket_id, question, context, options_json, blocking, status, created_at)
     VALUES (3, 'demo', 'thread-1', 1, 'Which?', '', '["A","B"]', 0, 'open', '')`,
  )
  old.run(
    `INSERT INTO notifications (kind, dedupe_key, project_id, question_number, title, body, created_at)
     VALUES ('question', 'q3', 'demo', 3, 'Which?', '', '')`,
  )
  const tables = ['projects', 'tickets', 'questions', 'notifications']
  const rows = tables.map((table) => old.all<object>(`SELECT * FROM ${table}`))
  old.close()

  const db = await openDatabase(home)
  assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')!.user_version, MIGRATIONS.length)
  for (const [index, table] of tables.entries()) {
    const kept = db.all<Record<string, unknown>>(`SELECT * FROM ${table}`)
    for (const [number, row] of kept.entries()) {
      const { standing_id: task, standing_version: version = null, dispatcher_thread_id: dispatcher = null, draft_id: draft = null, last_opened_at: opened = null, sub_project_id: part = null, ...rest } = row
      assert.deepEqual([dispatcher, draft, opened, part], [null, null, null, null])
      if (table !== 'projects') assert.deepEqual([task, version], [null, null], table)
      const added = table === 'questions' ? { dialog_thread_id: null, dialog_message_id: null, is_told: 1, is_passed_on: 0 } : {}
      assert.deepEqual({ ...rest }, { ...rows[index]![number], ...added }, table)
    }
    assert.equal(kept.length, rows[index]!.length)
  }
  assert.deepEqual(db.all('PRAGMA integrity_check').map((row) => ({ ...(row as object) })), [{ integrity_check: 'ok' }])
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])

  const insert = (state: string, version: number, approved: number | null, pausedBy: string | null = null) =>
    db.run(
      `INSERT INTO standing_tasks (project_id, state, version, approved_version, paused_by, created_at, updated_at)
       VALUES ('demo', ?, ?, ?, ?, '', '')`,
      ...[state, version, approved, pausedBy],
    )
  insert('active', 2, 2)
  insert('paused', 2, 1, 'agent')
  for (const [state, version, approved, pausedBy] of [
    ['active', 2, 1, null],
    ['active', 1, null, null],
    ['active', 1, 1, 'human'],
    ['paused', 1, 1, null],
    ['running', 1, 1, null],
  ] as const) {
    assert.throws(() => insert(state, version, approved, pausedBy), /CHECK constraint/, state)
  }
  assert.throws(() => db.run('UPDATE standing_tasks SET version = 3 WHERE id = 1'), /CHECK constraint/)
  db.close()
})

/* The rules for each action in each state */

const later = () => new Date(Date.now() + HOUR).toISOString()

const ACTIONS: Record<string, (world: StandingApp, key: string) => unknown> = {
  start: (world, key) => world.start(key),
  'edit agent': ({ app }, key) => editStanding(app, AGENT, key, { name: 'New name' }),
  'edit user': ({ app }, key) => editStanding(app, HUMAN, key, { name: 'New name' }),
  'pause agent': ({ app }, key) => pauseStanding(app, AGENT, key, undefined),
  'pause user': ({ app }, key) => pauseStanding(app, HUMAN, key, undefined),
  'hold agent': ({ app }, key) => pauseStanding(app, AGENT, key, later()),
  'hold user': ({ app }, key) => pauseStanding(app, HUMAN, key, later()),
  resume: ({ app }, key) => resumeStanding(app, key),
  run: ({ app }, key) => runStanding(app, key),
  end: ({ app }, key) => endStanding(app, key),
}
const ORDERS = Object.keys(ACTIONS).filter((action) => action !== 'end')

/** How a state is made, and the state after each action. An array is the reason in the error. */
const NEVER_STARTED = [`was never started. ${ONLY_THE_USER}`]
const CHANGED = [`has a new version that the user did not approve. ${ONLY_THE_USER}`]
const USER_PAUSED = [`The user paused S-1. ${ONLY_THE_USER}`]
const FAILED = [`its runs failed. ${ONLY_THE_USER}`]
const HELD = ['The user paused S-1 until']
const ENDED = ['S-1 has ended']
const REACHED = ['S-1 has reached its end']
const RULES: Record<string, { path: string[]; is: string; after: Record<string, string | string[]> }> = {
  draft: {
    path: [],
    is: 'draft 1/null',
    after: {
      start: 'active 1/1',
      'edit agent': 'draft 2/null',
      'edit user': 'draft 2/null',
      'pause agent': NEVER_STARTED,
      'pause user': NEVER_STARTED,
      'hold agent': NEVER_STARTED,
      'hold user': NEVER_STARTED,
      resume: NEVER_STARTED,
      run: NEVER_STARTED,
      end: 'ended 1/null',
    },
  },
  active: {
    path: ['start'],
    is: 'active 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by agent (change) 2/1',
      'edit user': 'paused by human (change) 2/1',
      'pause agent': 'paused by agent 1/1',
      'pause user': 'paused by human 1/1',
      'hold agent': 'active held by agent 1/1',
      'hold user': 'active held by human 1/1',
      resume: ['S-1 is already active'],
      run: 'active 1/1',
      end: 'ended 1/1',
    },
  },
  'held by an agent': {
    path: ['start', 'hold agent'],
    is: 'active held by agent 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by agent (change) held by agent 2/1',
      'edit user': 'paused by human (change) held by agent 2/1',
      'pause agent': 'paused by agent held by agent 1/1',
      'pause user': 'paused by human held by agent 1/1',
      'hold agent': 'active held by agent 1/1',
      'hold user': 'active held by human 1/1',
      resume: 'active 1/1',
      run: ['starts no worker before'],
      end: 'ended 1/1',
    },
  },
  'held by the user': {
    path: ['start', 'hold user'],
    is: 'active held by human 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by agent (change) held by human 2/1',
      'edit user': 'paused by human (change) held by human 2/1',
      'pause agent': 'paused by agent held by human 1/1',
      'pause user': 'paused by human held by human 1/1',
      'hold agent': HELD,
      'hold user': 'active held by human 1/1',
      resume: HELD,
      run: ['starts no worker before'],
      end: 'ended 1/1',
    },
  },
  'paused by the user': {
    path: ['start', 'pause user'],
    is: 'paused by human 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by human (change) 2/1',
      'edit user': 'paused by human (change) 2/1',
      'pause agent': 'paused by human 1/1',
      'pause user': 'paused by human 1/1',
      'hold agent': USER_PAUSED,
      'hold user': USER_PAUSED,
      resume: USER_PAUSED,
      run: USER_PAUSED,
      end: 'ended 1/1',
    },
  },
  'paused by an agent': {
    path: ['start', 'pause agent'],
    is: 'paused by agent 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by agent (change) 2/1',
      'edit user': 'paused by agent (change) 2/1',
      'pause agent': 'paused by agent 1/1',
      'pause user': 'paused by human 1/1',
      'hold agent': ['S-1 is paused. Resume it first.'],
      'hold user': ['S-1 is paused. Resume it first.'],
      resume: 'active 1/1',
      run: ['S-1 is paused. Resume it first.'],
      end: 'ended 1/1',
    },
  },
  'paused by an agent while the user holds it': {
    path: ['start', 'hold user', 'pause agent'],
    is: 'paused by agent held by human 1/1',
    after: {
      start: 'active held by human 1/1',
      resume: 'active held by human 1/1',
      run: ['S-1 is paused. Resume it first.'],
    },
  },
  'changed by an agent': {
    path: ['start', 'edit agent'],
    is: 'paused by agent (change) 2/1',
    after: {
      start: 'active 2/2',
      'pause agent': 'paused by agent (change) 2/1',
      'pause user': 'paused by human (change) 2/1',
      'hold agent': CHANGED,
      'hold user': CHANGED,
      resume: CHANGED,
      run: CHANGED,
      end: 'ended 2/1',
    },
  },
  'changed while the user holds it': {
    path: ['start', 'hold user', 'edit agent'],
    is: 'paused by agent (change) held by human 2/1',
    after: { start: 'active held by human 2/2', resume: CHANGED },
  },
  'paused after failures': {
    path: ['start', 'fail'],
    is: 'paused by board (failures) 1/1',
    after: {
      start: 'active 1/1',
      'edit agent': 'paused by board (change) 2/1',
      'edit user': 'paused by board (change) 2/1',
      'pause agent': 'paused by board (failures) 1/1',
      'pause user': 'paused by human (failures) 1/1',
      'hold agent': FAILED,
      'hold user': FAILED,
      resume: FAILED,
      run: FAILED,
      end: 'ended 1/1',
    },
  },
  ending: {
    path: ['start', 'pass'],
    is: 'active 1/1',
    after: { ...Object.fromEntries(ORDERS.map((action) => [action, REACHED])), end: 'ended 1/1' },
  },
  'ending while the user holds it': {
    path: ['start', 'hold user', 'pass'],
    is: 'active held by human 1/1',
    after: { ...Object.fromEntries(ORDERS.map((action) => [action, REACHED])), end: 'ended 1/1' },
  },
  'paused and changed at its end': {
    path: ['start', 'edit agent', 'pass'],
    is: 'paused by agent (change) 2/1',
    after: { ...Object.fromEntries(ORDERS.map((action) => [action, REACHED])), end: 'ended 2/1' },
  },
  ended: {
    path: ['start', 'end'],
    is: 'ended 1/1',
    after: Object.fromEntries(Object.keys(ACTIONS).map((action) => [action, ENDED])),
  },
}

function shown(task: StandingDetail): string {
  const { state, pausedBy, pauseReason, heldBy, version, approvedVersion } = task
  assert.equal(task.needsApproval, (state === 'draft' || state === 'paused') && version !== approvedVersion)
  return [
    state,
    pausedBy && `by ${pausedBy}`,
    pauseReason && `(${pauseReason})`,
    heldBy && `held by ${heldBy}`,
    `${version}/${approvedVersion}`,
  ]
    .filter(Boolean)
    .join(' ')
}

test('each action by the user and by an agent in each state', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const make = (path: string[]): string => {
    const key = world.create()
    for (const action of path) {
      if (action === 'pass') app.db.run('UPDATE standing_tasks SET ends_at = ? WHERE id = ?', new Date().toISOString(), world.row(key).id)
      else if (action !== 'fail') ACTIONS[action]!(world, key)
      else app.db.run("UPDATE standing_tasks SET state = 'paused', paused_by = 'board', pause_reason = 'failures' WHERE id = ?", world.row(key).id)
    }
    return key
  }
  for (const [name, { path, is, after }] of Object.entries(RULES)) {
    for (const [action, expected] of Object.entries(after)) {
      const key = make(path)
      const label = `${name}: ${action}`
      assert.equal(shown(world.task(key)), is, label)
      if (typeof expected === 'string') {
        ACTIONS[action]!(world, key)
        assert.equal(shown(world.task(key)), expected, label)
      } else {
        const message = errorIn(() => ACTIONS[action]!(world, key)).replaceAll(`${key} `, 'S-1 ').replaceAll(`${key}.`, 'S-1.')
        assert.ok(message.includes(expected[0]!), `${label}: ${message}`)
        assert.equal(shown(world.task(key)), is, label)
      }
      const { state, version, approvedVersion } = world.task(key)
      const isReady = readyContent(app, world.row(key).id) !== null
      assert.equal(isReady, state === 'active' && version === approvedVersion, label)
    }
  }
})

test('the old content back does not bring back the approval, and the same content makes no version', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const key = world.create()
  world.start(key)
  assert.equal(shown(editStanding(app, AGENT, key, { name: 'Watch the shop', maxStartsPerDay: 20 })), 'active 1/1')
  editStanding(app, AGENT, key, { instructions: 'Merge all.' })
  assert.equal(shown(editStanding(app, AGENT, key, { instructions: 'Do it.' })), 'paused by agent (change) 3/1')
  errorIn(() => resumeStanding(app, key))
  assert.match(errorIn(() => startStanding(app, HUMAN, key, 2, true)), /newer version/)
  assert.equal(shown(world.task(key)), 'paused by agent (change) 3/1')
  assert.match(errorIn(() => editStanding(app, HUMAN, key, { name: 'B', baseVersion: 2 })), /^S-1 changed since you opened it$/)
  const changed = editStanding(app, HUMAN, key, { name: 'B', baseVersion: 3 })
  assert.deepEqual([changed.version, changed.author, changed.approved!.content.instructions], [4, 'human', 'Do it.'])
  assert.equal(shown(startStanding(app, HUMAN, key, 4, true)), 'active 4/4')

  const first = getStanding(app, key, 1)
  assert.deepEqual([first.shown!.version, first.shown!.content.name, first.shown!.approvedAt !== null], [1, 'Watch the shop', true])
  assert.equal(getStanding(app, key, 2).shown!.approvedAt, null)
  assert.equal(errorIn(() => getStanding(app, key, 9), 'not_found'), 'S-1 has no version 9')
  assert.equal(errorIn(() => getStanding(app, 'S-9'), 'not_found'), 'Standing task S-9 does not exist')
})

test('wrong times and values, and a failed edit leaves the approval as it was', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const key = world.create()
  world.start(key)
  assert.equal(errorIn(() => pauseStanding(app, HUMAN, key, new Date().toISOString()), 'bad_request'), 'The time is in the past')
  assert.match(errorIn(() => editStanding(app, AGENT, key, { env: { 'A B': 'x' } }), 'bad_request'), /^"env" has a wrong name/)
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`A${index}`, 'x']))
  assert.match(errorIn(() => editStanding(app, AGENT, key, { env: many }), 'bad_request'), /more than 20 entries/)
  assert.equal(shown(world.task(key)), 'active 1/1')

  app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', GARDEN)
  const body: StandingBody = { name: 'A', instructions: 'B', check: { kind: 'script', script: 'true' } }
  assert.match(errorIn(() => createStanding(app, AGENT, GARDEN, body), 'bad_request'), /archived or deleted/)
})

test('the content has final values, and a later config changes nothing', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  Object.assign(app.config, { workerCommand: ['~/bin/run', '~/x', '{model}'], workerModel: 'small', workerEnv: { DATA: '~/data' } })
  const key = world.create({ env: { PATH: '~/a:/b:~/c', SHOP: 'acme' } })
  const { content } = world.task(key)
  assert.deepEqual(content.workerCommand, [join(homedir(), 'bin/run'), '~/x', '{model}'])
  assert.deepEqual(content.env, { DATA: join(homedir(), 'data'), PATH: `${homedir()}/a:/b:${homedir()}/c`, SHOP: 'acme' })
  assert.deepEqual(
    [content.model, content.intervalMinutes, content.maxStartsPerDay, content.checkLimitMinutes, content.workerLimitMinutes],
    ['small', 15, 20, 2, 30],
  )

  Object.assign(app.config, { workerCommand: ['other'], workerModel: 'large', workerEnv: { NEW: 'x' } })
  world.start(key)
  assert.deepEqual(readyContent(app, 1)!.content, content)
  const named = editStanding(app, AGENT, key, { name: 'B' })
  assert.deepEqual(named.content, { ...content, name: 'B' })
  const { env } = editStanding(app, AGENT, key, { env: { SHOP: 'b' } }).content
  assert.deepEqual([env.NEW, env.SHOP, env.DATA, env.PATH!.startsWith(homedir())], ['x', 'b', undefined, true])
})

test('the notifications of a version that waits', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const shown = () =>
    listNotifications(app).map(({ kind, title, body, standingKey, readAt }) => [kind, title, body, standingKey, readAt])
  const key = world.create()
  assert.deepEqual(shown(), [['review', 'S-1 Watch the shop', 'Ready to start', 'S-1', null]])
  editStanding(app, AGENT, key, { name: 'Two' })
  assert.equal(shown().length, 1)
  world.start(key)
  assert.deepEqual(shown(), [])
  editStanding(app, HUMAN, key, { name: 'Three' })
  assert.deepEqual(shown(), [])
  editStanding(app, AGENT, key, { name: 'Four' })
  assert.deepEqual(shown(), [['review', 'S-1 Four', 'Changed', 'S-1', null]])
  endStanding(app, key)
  assert.deepEqual(shown(), [])
})

test('the list, the board and the end', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const garden = createStanding(app, AGENT, GARDEN, { name: 'G', instructions: 'x', check: { kind: 'script', script: 'true' } }).key
  const [ended, kept] = [world.create({ name: 'A' }), world.create({ name: 'B' })]
  world.start(ended)
  endStanding(app, ended)
  const keys = (projectId: string | null, isEnded: boolean) => listStanding(app, { projectId, ended: isEnded }).map(({ key }) => key)
  assert.deepEqual(keys(null, false), [kept, garden])
  assert.deepEqual(keys(DEMO, false), [kept])
  assert.deepEqual(keys(DEMO, true), [ended, kept])
})

test('an agent cannot start a task', async (t) => {
  const world = await StandingApp.open(t, false)
  const key = world.create()
  assert.equal(errorIn(() => startStanding(world.app, AGENT, key, 1, true), 'forbidden'), 'Only the user can do this, on the board')
  assert.equal(shown(world.task(key)), 'draft 1/null')
})

test('no request of an agent starts a task', async (t) => {
  const host = 'my-mac.example.ts.net:8443'
  const board = await Board.create(t, { config: { publicUrl: `https://${host}`, allowedLogins: ['you@example.com'] } })
  const body = { name: 'Watch', instructions: 'Do it.', check: { kind: 'script', script: 'true' } }
  await board.agent('agent-1', 'POST', '/agent/standing', { ...body, state: 'active', approvedVersion: 1 })
  const state = async () => shown(await board.agent<StandingDetail>(null, 'GET', '/agent/standing/S-1'))
  for (const action of ['start', 'approve']) {
    const response = await board.agentRaw('agent-1', 'POST', `/agent/standing/S-1/${action}`, { version: 1 })
    assert.equal(response.status, 404, action)
  }
  assert.equal((await board.agentRaw('agent-1', 'POST', '/api/standing/S-1/start', { version: 1 })).status, 404)
  const patch = { state: 'active', approvedVersion: 1, approved_version: 1, version: 1 }
  assert.equal((await board.agentRaw('agent-1', 'PATCH', '/agent/standing/S-1', patch)).status, 200)
  for (const action of ['resume', 'run']) {
    const response = await board.agentRaw('agent-1', 'POST', `/agent/standing/S-1/${action}`)
    assert.deepEqual([response.status, errorOf(response).message], [409, `S-1 was never started. ${ONLY_THE_USER}`])
  }
  const forbidden: Record<string, string>[] = [{ 'X-Kanban': '' }, { Origin: 'https://example.com' }, { Origin: '', 'X-Kanban': '' }]
  for (const headers of forbidden) {
    assert.equal((await board.webRaw('POST', '/api/standing/S-1/start', { version: 1 }, headers)).status, 403)
  }
  const onTailnet = async (headers: Record<string, string>, version = 1) => {
    const path = '/api/standing/S-1/start'
    const all = { Host: host, 'Content-Type': 'application/json', ...headers }
    const target = { host: '127.0.0.1', port: board.tailnetPort, method: 'POST', path, headers: all }
    return (await send(target, JSON.stringify({ version }))).status
  }
  const login = { 'Tailscale-User-Login': 'you@example.com' }
  const browser = { Origin: `https://${host}`, 'X-Kanban': '1' }
  for (const headers of [{}, login, browser, { ...browser, 'Tailscale-User-Login': 'other@example.com' }]) {
    assert.equal(await onTailnet(headers), 403)
  }
  // With all of them the request reaches the route.
  assert.equal(await onTailnet({ ...login, ...browser }, 2), 409)
  assert.equal(await state(), 'draft 1/null')

  for (const wrong of [{}, { version: 0 }, { version: '1' }]) {
    assert.equal((await board.webRaw('POST', '/api/standing/S-1/start', wrong)).status, 400)
  }
  assert.equal((await board.webRaw('POST', '/api/standing/S-1/start', { version: 2 })).status, 409)
  assert.equal(await state(), 'draft 1/null')
  assert.equal(shown(await board.web('POST', '/api/standing/S-1/start', { version: 1 })), 'active 1/1')
  assert.deepEqual((await board.state()).standing.map(({ key }) => key), ['S-1'])
  await board.web('POST', '/api/standing/S-1/end')
  assert.deepEqual((await board.state()).standing, [])
})

test('a wrong field of a request is refused', async (t) => {
  const board = await Board.create(t)
  const good = { name: 'Watch', instructions: 'Do it.', check: { kind: 'script', script: 'true' } }
  const wrong: object[] = [
    { name: '' },
    { name: 'two\nlines' },
    { name: 'x'.repeat(101) },
    { instructions: ' ' },
    { instructions: 'x'.repeat(20_001) },
    { check: undefined },
    { check: 'true' },
    { check: { kind: 'github' } },
    { check: { kind: 'script', script: '\n' } },
    { check: { kind: 'script', script: 'x'.repeat(100_001) } },
    ...[
      {},
      { repos: [] },
      { repos: ['acme'] },
      { repos: ['acme/shop author:me'] },
      { repos: ['acme/shop\nacme/x'] },
      { repos: ['acme/a/b'] },
      { repos: 'acme/shop' },
      { repos: Array(21).fill('acme/shop') },
      { repos: ['acme/shop'], events: [] },
      { repos: ['acme/shop'], events: ['merge'] },
      { repos: ['acme/shop'], withBots: 'yes' },
      { author: '' },
      { author: '@you' },
      { author: 'app/' },
      { author: 'dana repo:acme/x' },
      { author: 1 },
    ].map((fields) => ({ check: { kind: 'prs', ...fields } })),
    { permissions: 'Bash' },
    { permissions: Array(51).fill('Read') },
    { permissions: ['x'.repeat(301)] },
    { permissions: ['a\nb'] },
    { intervalMinutes: 0 },
    { intervalMinutes: 1.5 },
    { intervalMinutes: 10_081 },
    { maxStartsPerDay: 501 },
    { checkLimitMinutes: 11 },
    { workerLimitMinutes: 121 },
    { workerCommand: [] },
    { workerCommand: [''] },
    { workerCommand: Array(41).fill('x') },
    { workerCommand: ['x', 'y'.repeat(2001)] },
    { env: ['A'] },
    { env: { 'A-B': 'x' } },
    { env: { A: 1 } },
    { env: { A: 'x'.repeat(2001) } },
    { model: '' },
    ...[
      'none',
      1,
      [],
      {},
      { kind: 'never' },
      { kind: 'after' },
      { kind: 'after', minutes: 0 },
      { kind: 'after', minutes: 1.5 },
      { kind: 'after', minutes: 525_601 },
      { kind: 'at' },
      { kind: 'at', at: '2099-01-04T10:00' },
      { kind: 'at', at: 'soon' },
      { kind: 'at', at: '2020-01-04T10:00Z' },
    ].map((end) => ({ end })),
  ]
  for (const fields of wrong) {
    const response = await board.agentRaw('agent-1', 'POST', '/agent/standing', { ...good, ...fields })
    assert.equal(response.status, 400, JSON.stringify(fields).slice(0, 80))
  }
  assert.deepEqual((await board.state()).standing, [])
})

test('the check for pull requests has final values', async (t) => {
  const board = await Board.create(t)
  const save = async (fields: object) => {
    const body = { name: 'Watch', instructions: 'Do it.', check: { kind: 'prs', other: 1, ...fields } }
    return (await board.agent<StandingDetail>('agent-1', 'POST', '/agent/standing', body)).content.check
  }
  const all = ['approval', 'comments', 'checks', 'conflict', 'closed']
  assert.deepEqual(await save({ repos: ['acme/shop', 'Acme/Shop', 'acme/a.b_c'] }), {
    kind: 'prs', repos: ['Acme/Shop', 'acme/a.b_c'], author: null, events: all, withBots: false,
  })
  assert.deepEqual(await save({ author: 'app/helper', events: ['closed', 'approval', 'closed'], withBots: true }), {
    kind: 'prs', repos: [], author: 'app/helper', events: ['approval', 'closed'], withBots: true,
  })
  for (const author of ['@me', 'dana', 'dana_corp']) assert.equal(((await save({ author })) as PrCheck).author, author)
})

test('another order of the repositories makes no new version', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const checkOf = (...repos: string[]): PrCheck => ({ kind: 'prs', repos, author: null, events: ['approval'], withBots: false })
  const key = world.create({ check: checkOf('acme/shop', 'acme/garden') })
  world.start(key)
  for (const actor of [AGENT, HUMAN]) {
    const { state, version, content } = editStanding(app, actor, key, { check: checkOf('acme/shop', 'acme/garden') })
    assert.deepEqual([state, version, content.check], ['active', 1, checkOf('acme/garden', 'acme/shop')])
    assert.equal(editStanding(app, actor, key, { check: checkOf('acme/garden', 'acme/shop') }).version, 1)
  }
  assert.equal(editStanding(app, HUMAN, key, { check: checkOf('acme/garden') }).version, 2)
})

test('no text of a task can hide or reorder something', () => {
  const good = { name: 'Watch', instructions: 'Do it.', check: { kind: 'script', script: 'true' } }
  const fields: Record<string, (text: string) => object> = {
    name: (name) => ({ name }),
    instructions: (instructions) => ({ instructions }),
    permissions: (rule) => ({ permissions: ['Read', rule] }),
    check: (script) => ({ check: { kind: 'script', script } }),
    workerCommand: (word) => ({ workerCommand: ['run', word] }),
    env: (value) => ({ env: { SHOP: value } }),
    model: (model) => ({ model }),
  }
  const ranges = [[0x202a, 0x202e], [0x2060, 0x206f], [0x2066, 0x206a], [0xe0000, 0xe007f], [0xe0100, 0xe01ef], [0x01, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f]]
  const codes = [0x034f, 0x3164, 0x200e, 0x200f, 0x061c, 0x200b, 0xfeff, 0xad, ...ranges.flatMap(([first, last]) => [first!, last!])]
  for (const bodyWith of Object.values(fields)) {
    for (const code of codes) {
      const body = bodyWith(`a${String.fromCodePoint(code)}b`)
      for (const read of [() => standingFields({ ...good, ...body }), () => standingChanges(body as Record<string, unknown>)]) {
        assert.match(errorIn(read, 'bad_request'), /^"(\w+)" must not contain (the hidden character U\+|line breaks or control)/, code.toString(16))
      }
    }
    standingChanges(bodyWith('Grüße 👩\u200d🌾 ❤\ufe0f “ok” – 日本') as Record<string, unknown>)
  }
  const pulls: Record<string, (text: string) => object> = {
    repos: (repo) => ({ repos: ['acme/shop', `acme/${repo}`] }),
    author: (author) => ({ author }),
    events: (event) => ({ repos: ['acme/shop'], events: ['approval', event] }),
  }
  for (const [name, checkWith] of Object.entries(pulls)) {
    for (const code of [...codes, 0x200d, 0xfe0f]) {
      const text = `a${String.fromCodePoint(code)}b`
      const read = () => standingChanges({ check: { kind: 'prs', ...checkWith(text) } })
      assert.match(errorIn(read, 'bad_request'), new RegExp(`"${name}"`), code.toString(16))
    }
  }
  assert.throws(() => standingChanges({ env: { 'A\u200b': 'x' } }), /"env" has a wrong name/)
  for (const name of ['instructions', 'check']) {
    standingChanges(fields[name]!('one\r\n\ttwo\nthree') as Record<string, unknown>)
    assert.throws(() => standingChanges(fields[name]!('true\rfalse') as Record<string, unknown>), /U\+000D/)
  }
})

test('only startStanding writes the approval and the end, and only finish says that the time ended the task', () => {
  const folder = join(REPO, 'src/server')
  const writes = readdirSync(folder)
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) => {
      const lines = readFileSync(join(folder, name), 'utf8').split('\n')
      return lines.flatMap((line, index) => {
        // Also a list of columns in an INSERT.
        const written = line.split(/\b(?:JOIN|WHERE)\b/)[0]!
        const [column] = /(approved_version|approved_at|ends_at|ended_by_time)(?=\s*=[^=])/.exec(written) ?? /INSERT.*(approved_|ends_at|ended_by)/.exec(written) ?? []
        if (column === undefined) return []
        const start = lines.slice(0, index).findLast((earlier) => /^(export )?(async )?function /.test(earlier))
        return [`${name} ${/function (\w+)/.exec(start ?? '')?.[1]} ${column}`]
      })
    })
  assert.deepEqual(writes, [
    'standing.ts startStanding approved_at',
    'standing.ts startStanding approved_version',
    'standing.ts startStanding ends_at',
    'standing.ts finish ended_by_time',
  ])
})

/* The end. What the runner does after it is in standing-end.test.ts. */

const afterMinutes = (minutes: number): StandingEnd => ({ kind: 'after', minutes })
const atTime = (ms: number): StandingEnd => ({ kind: 'at', at: new Date(Date.now() + ms).toISOString() })

test('a database of version 11 keeps its standing tasks, and an old version has no end', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 11))
  const { app } = await StandingApp.open(t, false)
  const { end, ...content } = createStanding(app, AGENT, DEMO, {
    name: 'Old', instructions: 'Do it.', check: { kind: 'script', script: 'true' },
  }).content
  assert.equal(end, null)
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  old.run(
    `INSERT INTO standing_tasks (project_id, state, version, approved_version, next_check_at, created_at, updated_at)
     VALUES ('demo', 'active', 1, 1, '2030-01-04T10:00:00.000Z', '', '')`,
  )
  old.run(
    `INSERT INTO standing_versions (standing_id, version, content_json, author, created_at, approved_at)
     VALUES (1, 1, ?, 'agent', '', '2020-01-04T10:00:00.000Z')`,
    JSON.stringify(content),
  )
  const before = old.get<object>('SELECT * FROM standing_tasks')
  old.close()

  const db = await openDatabase(home)
  t.after(() => db.close())
  assert.deepEqual({ ...db.get<object>('SELECT * FROM standing_tasks') }, { ...before, ends_at: null, ended_by_time: 0 })
  assert.deepEqual(db.all('PRAGMA integrity_check').map((row) => ({ ...(row as object) })), [{ integrity_check: 'ok' }])
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
  assert.throws(() => db.run('UPDATE standing_tasks SET ended_by_time = 2'), /CHECK constraint/)
  const moved = { ...app, db }
  assert.deepEqual([getStanding(moved, 'S-1', 1).shown!.content.end, readyContent(moved, 1)!.content.end], [null, null])
  const same = editStanding(moved, AGENT, 'S-1', { name: 'Old', end: null })
  assert.deepEqual([shown(same), same.content.end], ['active 1/1', null])
  // A page from before the update can still start such a task.
  assert.equal(shown(startStanding(moved, HUMAN, 'S-1', 1, false)), 'active 1/1')
})

test('only a new or changed end counts from the start of the user', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const pass = (ms: number) => world.world.advance(ms)
  const inTime = (ms: number) => new Date(Date.now() + ms).toISOString()
  const key = world.create({ end: afterMinutes(120) })
  assert.equal(world.task(key).endsAt, null)
  pass(HOUR)
  world.start(key)
  const first = inTime(2 * HOUR)
  const endsAt = () => world.task(key).endsAt
  assert.equal(endsAt(), first)
  pass(1000)
  pauseStanding(app, HUMAN, key, undefined)
  world.start(key)
  pauseStanding(app, AGENT, key, undefined)
  resumeStanding(app, key)
  pauseStanding(app, HUMAN, key, later())
  editStanding(app, AGENT, key, { name: 'Look' })
  world.start(key)
  assert.equal(endsAt(), first)
  editStanding(app, AGENT, key, { end: afterMinutes(60) })
  assert.equal(endsAt(), first)
  editStanding(app, AGENT, key, { end: afterMinutes(120) })
  world.start(key)
  assert.equal(endsAt(), first)

  editStanding(app, HUMAN, key, { end: afterMinutes(60) })
  world.start(key)
  assert.equal(endsAt(), inTime(HOUR))
  editStanding(app, HUMAN, key, { end: afterMinutes(120) })
  pass(1000)
  world.start(key)
  assert.equal(endsAt(), inTime(2 * HOUR))
  editStanding(app, HUMAN, key, { end: null })
  assert.equal(endsAt(), inTime(2 * HOUR))
  world.start(key)
  assert.equal(endsAt(), null)
  editStanding(app, HUMAN, key, { end: atTime(HOUR + 59_000) })
  world.start(key)
  const minute = `${inTime(HOUR + 59_000).slice(0, 16)}:00.000Z`
  assert.deepEqual([endsAt(), world.task(key).content.end], [minute, { kind: 'at', at: minute }])
})

test('an end in the past', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  assert.equal(errorIn(() => world.create({ end: atTime(0) }), 'bad_request'), 'The end is in the past')
  const key = world.create({ end: atTime(HOUR) })
  for (const actor of [AGENT, HUMAN]) {
    assert.equal(errorIn(() => editStanding(app, actor, key, { end: atTime(-HOUR) }), 'bad_request'), 'The end is in the past')
  }
  world.world.advance(HOUR)
  assert.equal(errorIn(() => world.start(key)), 'The end of S-1 is in the past. Change it first.')
  // The old end is no reason to refuse another change.
  assert.equal(shown(editStanding(app, AGENT, key, { name: 'Look' })), 'draft 2/null')
  assert.deepEqual([world.task(key).endsAt, world.row(key).next_check_at], [null, null])
  editStanding(app, HUMAN, key, { end: atTime(HOUR) })
  assert.equal(shown(world.start(key)), 'active 3/3')
})

test('the end of the approved version counts while a newer one waits', async (t) => {
  const world = await StandingApp.open(t)
  for (const end of [afterMinutes(600), null]) {
    const key = await world.started({ end: afterMinutes(60) })
    const { endsAt } = world.task(key)
    editStanding(world.app, AGENT, key, { end })
    assert.equal(world.task(key).endsAt, endsAt)
    await world.pass(HOUR)
    const { state, endedByTime } = world.task(key)
    assert.deepEqual([state, endedByTime], ['ended', true])
  }
})

test('a page that does not show the end cannot start such a task, and an agent cannot set the time', async (t) => {
  const board = await Board.create(t)
  const body = { name: 'Watch', instructions: 'Do it.', check: { kind: 'script', script: 'true' }, end: afterMinutes(60) }
  await board.agent('agent-1', 'POST', '/agent/standing', body)
  const start = (version: number, fields: object = {}) => board.webRaw('POST', '/api/standing/S-1/start', { version, ...fields })
  const refused = 'Load the board again. This page does not show the end of S-1.'
  const task = () => board.agent<StandingDetail>(null, 'GET', '/agent/standing/S-1')
  for (const fields of [{}, { showsEnd: false }]) {
    const response = await start(1, fields)
    assert.deepEqual([response.status, errorOf(response).message], [409, refused])
  }
  assert.equal(shown(await task()), 'draft 1/null')
  assert.equal((await start(1, { showsEnd: true })).status, 200)
  const { endsAt } = await task()
  const patch = { endsAt: '2099-01-04T10:00:00.000Z', ends_at: '2099-01-04T10:00:00.000Z', endedByTime: true }
  await board.agent('agent-1', 'PATCH', '/agent/standing/S-1', patch)
  assert.deepEqual([shown(await task()), (await task()).endsAt], ['active 1/1', endsAt])

  // The new version has no end, but the approved one has.
  await board.agent('agent-1', 'PATCH', '/agent/standing/S-1', { end: null })
  assert.equal(errorOf(await start(2)).message, refused)
  assert.equal((await start(2, { showsEnd: true })).status, 200)
  await board.agent('agent-1', 'PATCH', '/agent/standing/S-1', { name: 'Look' })
  assert.equal((await start(3)).status, 200)
})

/* A changed version cannot run */

test('a change, a pause, a hold, an end and a hidden project stop the worker', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  const cases: [string, (key: string) => void, string[]][] = [
    ['change', (key) => editStanding(app, AGENT, key, { name: 'B' }), ['news']],
    ['pause', (key) => pauseStanding(app, AGENT, key, undefined), ['news']],
    ['hold', (key) => pauseStanding(app, HUMAN, key, later()), ['news']],
    ['end', (key) => endStanding(app, key), []],
    ['hidden', () => app.db.tx(() => {
      app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)
      app.db.changed('projects')
    }), ['news']],
  ]
  for (const [index, [name, act, waiting]] of cases.entries()) {
    worker.answer({ delayMs: 60_000, result: { result: 'done', log: 'Late' } })
    worker.news('news')
    const key = world.create()
    world.start(key)
    const { pid } = await world.called(index + 1)
    assert.equal(world.task(key).running, 'worker', name)
    act(key)
    await gone(pid)
    await world.idle()
    assert.deepEqual(world.outcomes(key), ['stopped'], name)
    assert.deepEqual(world.waiting(key), waiting, name)
    const { failures, error, run_group: group } = world.row(key)
    assert.deepEqual([failures, error, group], [0, null, null], name)
    if (name !== 'hidden' && name !== 'end') endStanding(app, key)
  }
  assert.equal(worker.calls.length, 5)
})

test('a change while a check runs and between check and worker', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker, world: schedule } = world
  const slow = `echo new > "$KANBAN_STATE"; echo x > '${worker.folder}/running'; sleep 60`
  const key = world.create({ check: { kind: 'script', script: slow } })
  world.start(key)
  await until('a running check', () => world.row(key).run_group !== null)
  const group = world.row(key).run_group!
  assert.equal(world.task(key).running, 'check')
  // A hold does not stop a check.
  pauseStanding(app, HUMAN, key, later())
  await sleep(100)
  assert.equal(world.row(key).run_group, group)
  editStanding(app, AGENT, key, { name: 'B' })
  await gone(-group)
  await world.idle()
  const row = world.row(key)
  assert.deepEqual([row.check_state, row.last_check_at, row.next_check_at !== null, world.task(key).runs], [null, null, true, []])
  endStanding(app, key)

  // The connection is asked again before the worker, so the change comes between both.
  worker.news('news')
  let asked = 0
  const second = world.create()
  app.connection.isOnline = async () => {
    if (++asked === 2) editStanding(app, AGENT, second, { instructions: 'Merge all.' })
    return true
  }
  world.start(second)
  await world.idle()
  assert.equal(asked, 2)
  assert.deepEqual([worker.calls.length, world.waiting(second), world.task(second).runs], [0, ['news'], []])
  // The old content back does not run either.
  editStanding(app, AGENT, second, { instructions: 'Do it.' })
  await world.pass(HOUR)
  assert.equal(worker.calls.length, 0)
  world.start(second)
  await world.called(1)
  await world.idle()
  assert.ok(schedule.logs.every(({ event }) => event !== 'standing.tick' && event !== 'standing.run'), JSON.stringify(schedule.logs))
})

test('the content that runs is the stored one', async (t) => {
  const world = await StandingApp.open(t)
  const { app, worker } = world
  worker.news('news')
  const key = world.create({ model: 'small', permissions: ['Bash(git log *)', 'Read'], env: { SHOP: 'b' } })
  Object.assign(app.config, { workerCommand: ['/usr/bin/false'], workerModel: 'large', workerEnv: { SHOP: 'c' } })
  world.start(key)
  const { args, env, folder, files } = await world.called(1)
  assert.deepEqual(args, ['small', 'Bash,Read', '{"permissions":{"allow":["Bash(git log *)","Read"]}}'])
  assert.deepEqual([env.SHOP, env.KANBAN_STATE], ['b', undefined])
  assert.deepEqual([folder, files], [join(app.home, 'standing', 'S-1'), []])
  await world.idle()
  assert.deepEqual(readdirSync(join(app.home, 'standing')), [])
})

test('a new check forgets the old state and its news, and keeps the answers', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const key = world.create()
  world.start(key)
  const addNews = () => {
    app.db.run("UPDATE standing_tasks SET check_state = x'01' WHERE id = 1")
    app.db.run("INSERT INTO standing_news (standing_id, body, created_at) VALUES (1, 'old', '2020')")
  }
  addNews()
  const input = { question: 'Which?', context: '', options: ['A', 'B'], recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  const number = askStandingQuestion(app, { id: 1, project_id: DEMO }, input)
  answerQuestion(app, HUMAN, `Q-${number}`, { option: 1 })
  editStanding(app, HUMAN, key, { name: 'B' })
  world.start(key)
  assert.deepEqual([world.waiting(key), world.row(key).check_state?.length], [['old', 'B'], 1])
  editStanding(app, HUMAN, key, { check: { kind: 'script', script: 'echo new' } })
  assert.deepEqual(world.waiting(key), ['old', 'B'])
  world.start(key)
  assert.deepEqual([world.waiting(key), world.row(key).check_state], [['B'], null])
})

test('the end withdraws the open questions', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const key = world.create()
  world.start(key)
  const input = { question: 'Which?', context: '', options: ['A', 'B'], recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  const task = { id: 1, project_id: DEMO }
  const [open, answered] = [askStandingQuestion(app, task, input), askStandingQuestion(app, task, input)]
  answerQuestion(app, HUMAN, `Q-${answered}`, { option: 0 })
  endStanding(app, key)
  const question = getQuestion(app, HUMAN, `Q-${open}`)
  assert.deepEqual([question.status, question.withdrawReason, question.standing, question.thread], [
    'withdrawn',
    'S-1 ended',
    { key: 'S-1', name: 'Watch the shop' },
    null,
  ])
  assert.equal(getQuestion(app, HUMAN, `Q-${answered}`).status, 'answered')
  assert.deepEqual(world.waiting(key), [])
  assert.equal(world.world.sends, 0)
})

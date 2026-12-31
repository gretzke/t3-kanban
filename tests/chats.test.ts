import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { CHAT_STATES, T3Db } from '../src/server/t3-db.ts'
import { Board, CHAT, createFakeT3, DEMO, GARDEN, settle, temporaryFolder, waitFor } from './harness.ts'
import { hideT3 } from './watch-board.ts'

/** The state of an orchestrator chat, as the board reads and saves it. */

test('chatStates: each state, and no state for a thread that cannot be read', (t) => {
  const { t3 } = createFakeT3(join(temporaryFolder(t), 'fake-t3'), [])
  const add = (id: string) => t3.addThread({ id, projectId: DEMO, title: id })
  const setPayload = (id: string, payload: string) =>
    t3.agents.run('UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?', payload, id)
  const ids = ['live', 'settled', 'active', 'archived', 'deleted', 'settled-archived', 'reopened', 'broken', 'broken-archived']
  for (const id of ids) add(id)
  for (const id of ['settled', 'settled-archived', 'reopened']) t3.settle(id)
  t3.settle('reopened', false)
  setPayload('active', JSON.stringify({ settledOverride: 'active', lineage: { rootThreadId: 'active' } }))
  for (const id of ['archived', 'settled-archived', 'broken-archived']) t3.endThread(id, 'archived_at')
  t3.endThread('deleted', 'deleted_at')
  // T3 Code settles most background agents itself.
  for (const [id, relationship] of [['agent', 'subagent'], ['fork', 'fork']] as const) {
    t3.addAgentThread({ id, parent: 'live', projectId: DEMO, relationship })
    t3.settle(id)
  }
  for (const id of ['broken', 'broken-archived']) setPayload(id, '{"settledOverride": "settled"')

  const db = new T3Db(t3.t3Database, () => {})
  const states = db.chatStates([...ids, 'agent', 'fork', 'missing'])!
  assert.deepEqual(Object.fromEntries(states), {
    live: 'live',
    settled: 'settled',
    active: 'live',
    archived: 'gone',
    deleted: 'gone',
    'settled-archived': 'gone',
    reopened: 'live',
    'broken-archived': 'gone',
    agent: 'live',
    fork: 'settled',
  })
  assert.deepEqual([...db.chatStates([])!], [])
  assert.deepEqual(['settled', 'missing', 'broken'].map((id) => db.chatState(id)), ['settled', null, null])

  const database = new DatabaseSync(t3.t3Database, { readOnly: true })
  const plan = (database.prepare(`EXPLAIN QUERY PLAN ${CHAT_STATES}`).all() as { detail: string }[]).map(({ detail }) => detail)
  database.close()
  assert.ok(plan.some((detail) => /^SEARCH t USING INDEX sqlite_autoindex_\w+ \(thread_id=\?\)$/.test(detail)), plan.join('\n'))
  assert.ok(!plan.some((detail) => detail.startsWith('SCAN t')), plan.join('\n'))

  renameSync(t3.t3Database, `${t3.t3Database}.away`)
  assert.deepEqual([db.chatStates(['settled']), db.chatState('settled')], [null, null])
})

test('while the T3 database cannot be read, the last state stays, also after a new start of the server', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  await board.registerChat('gardener', GARDEN)
  board.t3.settle('gardener')
  const chats = async () =>
    Object.fromEntries(
      (await board.state()).projects.map(({ id, orchestrator, inactiveOrchestrator: inactive }) => [
        id,
        [orchestrator?.id ?? null, inactive && [inactive.id, inactive.reason]],
      ]),
    )
  const expected = { [DEMO]: [CHAT, null], [GARDEN]: [null, ['gardener', 'settled']] }
  await waitFor('the settled chat', async () => (await chats())[GARDEN]![0] === null)

  const bringBack = hideT3(board)
  await settle()
  assert.deepEqual(await chats(), expected)
  await board.kill()
  await board.start()
  await settle()
  assert.deepEqual(await chats(), expected)
  const { key } = await board.createTicket('Seeds', { projectId: GARDEN })
  await board.messages(0, 'gardener')
  assert.equal((await board.ticket(key)).delivery!.reason, 'no_orchestrator')

  bringBack()
  board.t3.settle('gardener', false)
  await board.messages(1, 'gardener')
  assert.deepEqual(await chats(), { [DEMO]: [CHAT, null], [GARDEN]: ['gardener', null] })
})

test('a settled background agent that is the orchestrator chat still counts', async (t) => {
  const board = await Board.create(t, { config: { allowChildOrchestrator: true } })
  board.t3.addThread({ id: 'parent', projectId: DEMO, title: 'Parent' })
  board.t3.addAgentThread({ id: 'child', parent: 'parent', projectId: DEMO, title: 'Child' })
  await board.agent('child', 'POST', '/agent/orchestrator', { userAsked: true })
  board.t3.settle('child')
  await settle()
  await board.createTicket('For the child')
  await board.messages(1, 'child')
  assert.equal((await board.state()).projects.find(({ id }) => id === DEMO)!.orchestrator!.id, 'child')
})

test('the update of a database of version 12: the order, the chats, and the other columns of a thread', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 12))
  const time = '2030-01-04T12:00:00.000Z'
  for (const [id, chat, usedAt] of [['known', 'chat-1', time], ['new', 'chat-2', null], ['none', null, null]] as const) {
    old.run(
      `INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, last_used_at, updated_at)
       VALUES (?, ?, '/tmp/demo', ?, ?, ?, '')`,
      id, id, id.toUpperCase(), chat, usedAt,
    )
  }
  old.run("INSERT INTO threads (thread_id, project_id, link, title, seen_at) VALUES ('chat-1', 'known', 'link', 'Main', ?)", time)
  old.run("INSERT INTO threads (thread_id, project_id, seen_at) VALUES ('worker', 'known', ?)", time)
  old.close()

  const db = await openDatabase(home)
  assert.deepEqual(
    db.all<{ id: string; opened: string | null }>('SELECT id, last_opened_at AS opened FROM projects ORDER BY id').map((row) => ({ ...row })),
    [{ id: 'known', opened: time }, { id: 'new', opened: null }, { id: 'none', opened: null }],
  )
  const threads = db.all<Record<string, string | null>>('SELECT * FROM threads ORDER BY thread_id').map((row) => ({ ...row }))
  const [first, second, worker] = threads
  assert.equal(threads.length, 3)
  assert.deepEqual(first, {
    thread_id: 'chat-1', project_id: 'known', link: 'link', title: 'Main', seen_at: time, chat_state: 'live', chat_of: 'known',
    chat_sub_project_id: null,
  })
  assert.deepEqual([second!.thread_id, second!.project_id, second!.chat_of], ['chat-2', null, 'new'])
  assert.match(second!.seen_at!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepEqual([worker!.thread_id, worker!.chat_of, worker!.chat_state], ['worker', null, 'live'])
  assert.throws(() => db.run("UPDATE threads SET chat_state = 'other'"))
  db.close()
})

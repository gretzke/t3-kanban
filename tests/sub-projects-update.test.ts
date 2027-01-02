import assert from 'node:assert/strict'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase, type Db } from '../src/server/db.ts'
import { addDispatcherThread, DISPATCHER } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, GARDEN, temporaryFolder } from './harness.ts'

const OLD = '2020-01-01T00:00:00.000Z'
const STATES = ['pending', 'sending', 'sent', 'failed', 'uncertain', 'cancelled']
const NEWS = ['tickets', 'starts', 'stalls', 'notes', 'loss']

type Row = Record<string, unknown>

const tablesOf = (db: Db) =>
  db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name }) => name)
const rowsOf = (db: Db, table: string) => db.all<Row>(`SELECT * FROM ${table} ORDER BY 1, 2`).map((row) => ({ ...row }))

test('the update of a database of version 13 keeps all rows, and what waits goes out', async (t) => {
  const board = await Board.create(t)
  await board.kill()
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  addDispatcherThread(board.t3)
  board.t3.addThread({ id: 'asker', projectId: DEMO, title: 'Asks' })
  for (const name of readdirSync(board.home)) if (name.startsWith('kanban.db')) rmSync(join(board.home, name))
  const old = await openDatabase(board.home, MIGRATIONS.slice(0, 13))
  for (const [id, prefix, chat, dispatcher] of [[DEMO, 'DEMO', CHAT, DISPATCHER], [GARDEN, 'GP', null, null]] as const) {
    old.run(
      `INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, dispatcher_thread_id, next_number, updated_at)
       VALUES (?, ?, '/tmp/demo', ?, ?, ?, 100, '')`,
      id, prefix, prefix, chat, dispatcher,
    )
  }
  for (const [id, chatOf, state] of [[CHAT, DEMO, 'live'], ['former', DEMO, 'settled'], ['asker', null, 'live']] as const) {
    old.run('INSERT INTO threads (thread_id, project_id, title, seen_at, chat_of, chat_state) VALUES (?, ?, ?, ?, ?, ?)', id, DEMO, id, OLD, chatOf, state)
  }
  const insertMessage = (news: string | null, state: string, question: number | null = null) =>
    old.insert(
      `INSERT INTO messages (project_id, kind, question_number, news, body, from_dispatcher, ref, state, attempts,
         next_try_at, first_attempt_at, attempt_at, thread_id, created_at, updated_at)
       VALUES (:project, :kind, :question, :news, :body, 0, :ref, :state, :attempts, :old, :attempt, :attempt, :thread, :old, :old)`,
      {
        project: DEMO, kind: question === null ? 'board' : 'answer', question, news, body: news === 'notes' ? `Note ${state}` : null,
        ref: `kb-${news}-${state}`, state, attempts: state === 'pending' ? 0 : 1, old: OLD,
        attempt: state === 'pending' ? null : OLD, thread: state === 'pending' ? null : CHAT,
      },
    )
  for (const [index, state] of STATES.entries()) {
    old.run(
      `INSERT INTO questions (number, project_id, thread_id, question, context, options_json, blocking, status, answer_option, created_at)
       VALUES (?, ?, 'asker', 'Which?', '', '["A","B"]', 0, 'answered', 0, '')`,
      index + 1, DEMO,
    )
    insertMessage(null, state, index + 1)
    for (const news of NEWS) insertMessage(news, state)
  }
  const idOf = (news: string, state = 'pending') => old.get<{ id: number }>('SELECT id FROM messages WHERE ref = ?', `kb-${news}-${state}`)!.id
  const insertTicket = (number: number, title: string, parent: number | null = null) =>
    old.insert(
      `INSERT INTO tickets (project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at, parent_id)
       VALUES (?, ?, ?, 'todo', ?, 'human', ?, ?, ?, ?)`,
      DEMO, number, title, number, OLD, OLD, OLD, parent,
    )
  const plain = insertTicket(1, 'Plain')
  const child = insertTicket(2, 'Child', plain)
  const due = insertTicket(3, 'Due')
  old.run('INSERT INTO comments (id, ticket_id, author, body, created_at) VALUES (1, ?, \'human\', \'Look here\', ?)', plain, OLD)
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (?, ?), (?, ?), (?, ?)', idOf('tickets'), plain, idOf('tickets'), child, idOf('tickets', 'sent'), child)
  old.run('INSERT INTO message_items (message_id, ticket_id, comment_id) VALUES (?, ?, 1)', idOf('tickets'), plain)
  old.run('INSERT INTO starts (ticket_id, due_at) VALUES (?, ?)', due, OLD)
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (?, ?)', idOf('starts'), due)
  old.run(
    `INSERT INTO agent_stalls (message_id, thread_id, run_id, chat_id, title, kind, since, created_at)
     VALUES (?, 'agent', 'run', ?, 'Fix the login', 'quiet', ?, ?)`,
    idOf('stalls', 'sent'), CHAT, OLD, new Date().toISOString(),
  )
  const lost = [['earlier', 'handed_over', idOf('loss', 'sent')], [DISPATCHER, null, null]] as const
  for (const [id, reason, alert] of lost) {
    old.run(
      `INSERT INTO dispatchers (thread_id, project_id, buffers_json, registered_at, lost_reason, lost_since, alert_id)
       VALUES (?, ?, '["buffer"]', ?, ?, ?, ?)`,
      id, DEMO, OLD, reason, reason && OLD, alert,
    )
  }
  for (const [state, project] of [['started', DEMO], ['failed', DEMO], ['starting', GARDEN]] as const) {
    old.run('INSERT INTO chat_starts (project_id, ref, state, attempt_at) VALUES (?, ?, ?, ?)', project, `kb-start-${state}`, state, OLD)
  }
  const tables = tablesOf(old)
  const before = new Map(tables.map((table) => [table, rowsOf(old, table)]))
  old.close()

  const updated = await openDatabase(board.home)
  assert.deepEqual(tablesOf(updated), [...tables, 'sub_projects', 'sign_ins', 'sign_in_waiters'].sort())
  assert.deepEqual(rowsOf(updated, 'sub_projects'), [])
  const added: Record<string, Row> = {
    questions: { dialog_thread_id: null, dialog_message_id: null, is_told: 1, is_passed_on: 0 },
    push_jobs: { is_direct: 0 },
    tickets: { sub_project_id: null },
    messages: { sub_project_id: null, receiver_sub_project_id: null, waiter_id: null, has_sign_in_rule: 0 },
    message_items: { is_moved: 0, is_obsolete: 0 },
    dispatchers: { sub_project_id: null, wake_id: null, wakes: 0, needs_sign_in_rule: 1 },
    threads: { chat_sub_project_id: null },
    chat_starts: { sub_project_id: null, title: 'Orchestrator', origin: 'due' },
  }
  for (const table of tables) {
    // Version 15 cancels a message about a loss that waits.
    const isOldLoss = ({ news, state }: Row) => table === 'messages' && news === 'loss' && (state === 'pending' || state === 'sending')
    const expected = before.get(table)!.map((row) => ({ ...row, ...added[table], ...(isOldLoss(row) ? { state: 'cancelled' } : {}) }))
    assert.deepEqual(rowsOf(updated, table), expected, table)
  }
  assert.deepEqual({ ...updated.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  assert.deepEqual(updated.all('PRAGMA foreign_key_check'), [])
  const backups = readdirSync(join(board.home, 'backups'))
  assert.equal(backups.length, 1)
  assert.match(backups[0]!, /^kanban-v13-.+\.db$/)
  // No command of the old server runs, so nothing can tell what became of these sends and of this start.
  updated.run("DELETE FROM messages WHERE state = 'sending'")
  updated.run("DELETE FROM chat_starts WHERE state = 'starting'")
  updated.close()

  await board.start()
  const messages = await board.messages(3, DISPATCHER)
  assert.match((await board.messages(1, 'asker'))[0]!, /^The user answered question Q-1 /)
  assert.ok(messages.some((message) => message.includes('Tickets in Todo:\n- DEMO-1 Plain\n- DEMO-2 Child (sub-ticket of DEMO-1 Plain)\n\nComment from the user on DEMO-1:\nLook here\n')))
  assert.ok(messages.some((message) => message.includes('- DEMO-3 Due (start time ')))
  assert.ok(messages.some((message) => message.includes('Note pending')))
  assert.deepEqual(board.t3.messages(CHAT), [])
})

test('the rules of the new tables', async (t) => {
  const db = await openDatabase(temporaryFolder(t))
  for (const id of ['a', 'b']) db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES (?, ?, '/tmp/demo', ?, '')", id, id, id)
  const insert = (project: string, name: string, deletedAt: string | null = null) =>
    db.insert("INSERT INTO sub_projects (project_id, name, created_at, updated_at, deleted_at) VALUES (?, ?, '', '', ?)", project, name, deletedAt)
  const web = insert('a', 'Web')
  insert('b', 'Web')
  insert('a', 'Api', OLD)
  insert('a', 'Api')
  assert.throws(() => insert('a', 'WEB'), /UNIQUE constraint failed/)
  assert.throws(() => db.run("UPDATE sub_projects SET orchestrator_thread_id = 'chat', deleted_at = '' WHERE id = ?", web), /CHECK constraint failed/)

  const addTicket = (number: number, parent: number | null, subProject: number | null) =>
    db.insert(
      `INSERT INTO tickets (project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at, parent_id, sub_project_id)
       VALUES ('a', ?, 'T', 'todo', 0, 'human', '', '', '', ?, ?)`,
      number, parent, subProject,
    )
  const parent = addTicket(1, null, web)
  addTicket(2, parent, null)
  assert.throws(() => addTicket(3, parent, web), /CHECK constraint failed/)
  assert.throws(() => db.run('DELETE FROM sub_projects WHERE id = ?', web), /FOREIGN KEY constraint failed/)

  let count = 0
  const start = (subProject: number | null, state: string, origin = 'user') =>
    db.run("INSERT INTO chat_starts (project_id, sub_project_id, ref, state, origin, attempt_at) VALUES ('a', ?, ?, ?, ?, '')", subProject, `kb-${count++}`, state, origin)
  start(null, 'starting', 'due')
  start(web, 'requested')
  start(web, 'failed')
  assert.throws(() => start(null, 'requested'), /UNIQUE constraint failed/)
  assert.throws(() => start(web, 'starting'), /UNIQUE constraint failed/)
  assert.throws(() => start(web, 'started', 'other'), /CHECK constraint failed/)
  assert.throws(() => db.run("INSERT INTO messages (project_id, kind, news, ref, state, next_try_at, created_at, updated_at) VALUES ('a', 'board', 'other', 'r', 'pending', '', '', '')"), /CHECK constraint failed/)
  db.close()
})

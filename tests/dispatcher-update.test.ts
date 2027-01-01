import assert from 'node:assert/strict'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { addDispatcherThread, DISPATCHER } from './dispatcher-app.ts'
import { minutesAgo } from './fake-agents.ts'
import { Board, CHAT, DEMO, temporaryFolder } from './harness.ts'

const STATES = ['pending', 'sending', 'sent', 'failed', 'uncertain', 'cancelled']
const OLD = '2020-01-01T00:00:00.000Z'

test('the update of a database of version 7 keeps what each message is about, and what waits goes out', async (t) => {
  const board = await Board.create(t, { timing: { agentQuietMs: 1 } })
  await board.kill()
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  const since = minutesAgo(23)
  const run = board.t3.agents.addRunning({ id: 'agent', parent: CHAT, title: 'Fix the login' }, since)
  for (const name of readdirSync(board.home)) if (name.startsWith('kanban.db')) rmSync(join(board.home, name))
  const old = await openDatabase(board.home, MIGRATIONS.slice(0, 7))
  old.run(
    `INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, next_number, updated_at)
     VALUES (?, 'Demo', '/tmp/demo', 'DEMO', ?, 100, '')`,
    DEMO,
    CHAT,
  )
  const insert = (kind: string, news: string | null, state: string, question: number | null = null, ref = `kb-${news}-${state}`): number =>
    old.insert(
      `INSERT INTO messages (project_id, kind, question_number, is_start, is_stall, ref, state, next_try_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
      DEMO, kind, question, Number(news === 'starts'), Number(news === 'stalls'), ref, state, OLD, OLD,
    )
  const expected = new Map<number, [news: string | null, state: string]>()
  for (const [index, state] of STATES.entries()) {
    old.run(
      `INSERT INTO questions (number, project_id, thread_id, question, context, options_json, blocking, status, answer_option, created_at)
       VALUES (?, ?, 'asker', 'Which?', '', '["A","B"]', 0, 'answered', 0, '')`,
      index + 1,
      DEMO,
    )
    expected.set(insert('answer', null, state, index + 1, `kb-answer-${index}`), [null, state])
    for (const news of ['tickets', 'starts', 'stalls']) {
      expected.set(insert('board', news, state), [news, state])
    }
  }
  const idOf = (news: string) => old.get<{ id: number }>('SELECT id FROM messages WHERE ref = ?', `kb-${news}-pending`)!.id
  const insertTicket = (number: number, title: string) =>
    old.insert(
      `INSERT INTO tickets (project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at)
       VALUES (?, ?, ?, 'todo', ?, 'human', ?, ?, ?)`,
      DEMO, number, title, number, OLD, OLD, OLD,
    )
  const ticket = insertTicket(1, 'Due')
  const plain = insertTicket(2, 'Plain')
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (?, ?)', idOf('tickets'), plain)
  old.run('INSERT INTO starts (ticket_id, due_at) VALUES (?, ?)', ticket, OLD)
  old.run('INSERT INTO message_items (message_id, ticket_id) VALUES (?, ?)', idOf('starts'), ticket)
  old.run(
    `INSERT INTO agent_stalls (message_id, thread_id, run_id, chat_id, title, kind, since, created_at)
     VALUES (?, 'agent', ?, ?, 'Fix the login', 'quiet', ?, ?)`,
    idOf('stalls'), run, CHAT, since, minutesAgo(1),
  )
  old.close()

  const updated = await openDatabase(board.home)
  const rows = updated.all<Record<string, unknown>>('SELECT * FROM messages')
  assert.deepEqual(new Map(rows.map(({ id, news, state }) => [id, [news, state]])), expected)
  for (const row of rows) {
    assert.ok(!('is_start' in row) && !('is_stall' in row))
    assert.equal(row.body, null)
  }
  assert.deepEqual({ ...updated.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  assert.deepEqual(updated.all('PRAGMA foreign_key_check'), [])
  // No command of the old server runs, so nothing can tell what became of these sends.
  updated.run("DELETE FROM messages WHERE state = 'sending'")
  updated.close()

  board.t3.addThread({ id: 'asker', projectId: DEMO, title: 'Asks' })
  await board.start()
  const messages = await board.messages(3)
  assert.match((await board.messages(1, 'asker'))[0]!, /^The user answered question Q-1 /)
  assert.ok(messages.some((message) => message.includes('Tickets in Todo:\n- DEMO-2 Plain\n')))
  assert.ok(messages.some((message) => message.includes('- DEMO-1 Due (start time ')))
  assert.ok(messages.some((message) => message.includes('- "Fix the login" shows no activity for ')))
  assert.equal((await board.state()).projects[0]!.dispatcher, null)
})

test('the update of a database of version 9 keeps the dispatchers with their loss and the notes, but not the message about a loss that waits', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 9))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at, dispatcher_thread_id) VALUES (?, 'Demo', '/tmp/demo', 'DEMO', '', 'second')", DEMO)
  const insert = (news: string, body: string | null) =>
    old.insert(
      `INSERT INTO messages (project_id, kind, news, body, ref, state, next_try_at, created_at, updated_at)
       VALUES (?, 'board', ?, ?, ?, 'pending', ?, ?, '')`,
      DEMO, news, body, `kb-${news}`, OLD, OLD,
    )
  const alert = insert('loss', null)
  insert('notes', 'Hello')
  const rows = [
    { thread_id: 'first', project_id: DEMO, buffers_json: '["a"]', registered_at: OLD, lost_reason: null, lost_since: null, lost_run_id: null, alert_id: null },
    { thread_id: 'second', project_id: DEMO, buffers_json: '["b","c"]', registered_at: OLD, lost_reason: 'failed', lost_since: OLD, lost_run_id: 'run', alert_id: alert },
  ]
  for (const row of rows) old.run(`INSERT INTO dispatchers VALUES (${Object.keys(row).map((name) => `:${name}`).join(', ')})`, row)
  old.close()

  const updated = await openDatabase(home)
  const saved = () => updated.all<object>('SELECT * FROM dispatchers ORDER BY thread_id').map((row) => ({ ...row }))
  assert.deepEqual(saved(), rows.map((row) => ({ ...row, alert_id: null, sub_project_id: null, wake_id: null, wakes: 0, needs_sign_in_rule: 1 })))
  assert.deepEqual(
    updated.all<object>('SELECT news, body, state, from_dispatcher FROM messages ORDER BY id').map((row) => ({ ...row })),
    [
      { news: 'loss', body: null, state: 'cancelled', from_dispatcher: 0 },
      { news: 'notes', body: 'Hello', state: 'pending', from_dispatcher: 0 },
    ],
  )
  updated.run("UPDATE dispatchers SET lost_reason = 'handed_over' WHERE thread_id = 'first'")
  assert.throws(() => updated.run("UPDATE dispatchers SET lost_reason = 'other'"), /CHECK constraint failed/)
  updated.run("UPDATE dispatchers SET alert_id = ?1, wake_id = ?1 WHERE thread_id = 'second'", alert)
  updated.run('DELETE FROM messages WHERE id = ?', alert)
  assert.deepEqual({ ...updated.get<object>("SELECT alert_id, wake_id FROM dispatchers WHERE thread_id = 'second'") }, { alert_id: null, wake_id: null })
  assert.deepEqual({ ...updated.get<object>('PRAGMA integrity_check') }, { integrity_check: 'ok' })
  assert.deepEqual(updated.all('PRAGMA foreign_key_check'), [])
  updated.close()
})

const SHORT = { agentCheckMs: 100, dispatcherLostMs: 600 }

for (const [name, reason, alertState, first] of [
  ['handed over', 'handed_over', 'pending', /^You are the dispatcher of Demo\. You handed over, but no new dispatcher started, so the board emptied your context and you continue\./],
  ['handed over, and the chat knows it', 'handed_over', 'sent', /^You are the dispatcher of Demo\. You handed over, /],
  ['failed, and the chat knows it', 'failed', 'sent', /^You are the dispatcher of Demo\. Your last turn failed, /],
] as const) {
  test(`after the update of a database of version 14 the board wakes a dispatcher that ${name}, and the chat hears nothing`, async (t) => {
    const board = await Board.create(t, { timing: SHORT })
    await board.kill()
    const { t3 } = board
    t3.behave({ turn: { status: 'completed' } })
    t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
    addDispatcherThread(t3)
    t3.agents.setDriver(DISPATCHER, 'claudeAgent')
    const endedAt = minutesAgo(30)
    const run = t3.agents.addRun(DISPATCHER, { status: reason === 'failed' ? 'failed' : 'completed', startedAt: minutesAgo(31), completedAt: endedAt })
    for (const name of readdirSync(board.home)) if (name.startsWith('kanban.db')) rmSync(join(board.home, name))
    const old = await openDatabase(board.home, MIGRATIONS.slice(0, 14))
    old.run(
      `INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, dispatcher_thread_id, next_number, updated_at)
       VALUES (?, 'Demo', '/tmp/demo', 'DEMO', ?, ?, 100, '')`,
      DEMO, CHAT, DISPATCHER,
    )
    old.run('INSERT INTO threads (thread_id, project_id, title, seen_at, chat_of, chat_state) VALUES (?1, ?2, ?1, ?3, ?2, \'live\')', CHAT, DEMO, OLD)
    const insert = (news: string, state: string) =>
      old.insert(
        `INSERT INTO messages (project_id, kind, news, body, ref, state, attempts, next_try_at, first_attempt_at, attempt_at, thread_id, created_at, updated_at)
         VALUES (:project, 'board', :news, :body, :ref, :state, 1, :old, :attempt, :attempt, :thread, :old, :old)`,
        {
          project: DEMO, news, body: news === 'notes' ? 'Kept' : null, ref: `kb-${news}`, state, old: OLD,
          attempt: state === 'sent' ? minutesAgo(20) : null, thread: state === 'sent' ? CHAT : null,
        },
      )
    const alert = insert('loss', alertState)
    // A note would start one that failed.
    if (reason !== 'failed') insert('notes', 'pending')
    old.run(
      `INSERT INTO dispatchers (thread_id, project_id, buffers_json, registered_at, lost_reason, lost_since, lost_run_id, alert_id)
       VALUES (?, ?, '[]', ?, ?, ?, ?, ?)`,
      DISPATCHER, DEMO, OLD, reason, endedAt, reason === 'failed' ? run : null, alert,
    )
    old.close()

    await board.start()
    const messages = await board.messages(reason === 'failed' ? 1 : 3, DISPATCHER)
    if (reason !== 'failed') assert.match(messages.shift()!, /^\/clear kb-[0-9a-f]{12}$/)
    assert.match(messages[0]!, first)
    if (reason !== 'failed') assert.match(messages[1]!, /\n\nKept\n\n/)
    assert.equal(board.row<{ state: string }>("SELECT state FROM messages WHERE news = 'loss'").state, alertState === 'sent' ? 'sent' : 'cancelled')
    await board.messages(0)
  })
}

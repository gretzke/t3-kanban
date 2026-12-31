import assert from 'node:assert/strict'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { minutesAgo } from './fake-agents.ts'
import { Board, CHAT, DEMO } from './harness.ts'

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

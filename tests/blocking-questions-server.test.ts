import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MIGRATIONS, openDatabase, type Db } from '../src/server/db.ts'
import type { Question } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, CHAT, DEMO, temporaryFolder, waitFor } from './harness.ts'

const ask = ['question', 'ask', 'Which color?', '--option', 'Red', '--option', 'Blue', '--blocking']
const pass = ['question', 'pass-on', 'Q-1']

async function setup(t: TestContext) {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
  const cli = async (thread: string, args: string[], code = 0) => {
    const result = await runCli(board.home, args, { thread })
    assert.equal(result.code, code, result.stderr)
    return (code ? result.stderr : result.stdout).trimEnd()
  }
  const reply = () => board.t3.addDialog(CHAT, {
    status: 'completed', questions: [{ id: 'color', question: 'Q-1 Which color?' }], answers: { color: 'Blue' },
  })
  return { board, cli, reply }
}

test('the command takes only a key and the chat sees its own answer without a message', async (t) => {
  const { board, cli, reply } = await setup(t)
  const instructions = await cli(CHAT, ask)
  assert.match(instructions, /^Q-1  open  Which color\?\nAsk the user now\. No other thread does it\./)
  assert.match(instructions, /question pass-on <KEY>/)
  await cli(CHAT, [...pass, 'Red'], 2)
  await cli(CHAT, [...pass, '--text', 'Red'], 2)
  assert.match(await cli(CHAT, pass, 3), /The newest dialog about Q-1/)
  reply()
  assert.equal(await cli(CHAT, pass), 'Q-1  answered  Which color?  Answer: Blue\nThis thread asked, so continue with the answer here. No message comes.')
  assert.match(await cli(CHAT, ['question', 'show', 'Q-1']), /Answer of the user, passed on by the orchestrator chat: Blue/)
  assert.match(await cli(CHAT, pass, 3), /Q-1 is already answered: Blue\. That answer counts\. Tell nobody the other one\./)
  assert.equal(board.row('SELECT 1 FROM messages'), undefined)
  assert.deepEqual(await board.notifications(), [])
})

test('the route ignores an invented answer and refuses another thread even after the close', async (t) => {
  const { board, cli, reply } = await setup(t)
  await cli('worker', ask)
  await board.messages(1)
  const path = '/agent/questions/Q-1/pass-on'
  const fake = { text: 'Red', option: 0 }
  assert.equal((await board.agentRaw(CHAT, 'POST', path, fake)).status, 409)
  reply()
  assert.equal((await board.agentRaw('worker', 'POST', path, fake)).status, 403)
  const { question, isOwn } = await board.agent<{ question: Question; isOwn: boolean }>(CHAT, 'POST', path, fake)
  assert.equal(isOwn, false)
  assert.deepEqual(question.answer, { isPassedOn: true, option: 1, text: 'Blue' })
  assert.equal((await board.agentRaw('worker', 'POST', path, fake)).status, 403)
  assert.equal((await board.webRaw('POST', '/api/questions/Q-1/answer', { option: 0 })).status, 409)
  assert.match((await board.messages(1, 'worker'))[0]!, /Answer: Blue\n/)
  assert.deepEqual(board.t3.calls('send').map((args) => args[2]), [CHAT, 'worker'])
  assert.deepEqual(await board.notifications(), [])
})

async function crashAfterArrival(board: Board, target: string) {
  await waitFor('arrival', () => board.t3.messages(target).length === 1)
  await board.kill()
  board.t3.behave({ turn: { status: 'completed' } })
  const state = () => board.row<{ state: string }>('SELECT state FROM messages ORDER BY id DESC').state
  assert.equal(state(), 'sending')
  await board.start()
  await waitFor('recovery', () => state() === 'sent')
  assert.equal(board.t3.messages(target).length, 1)
}

test('SIGKILL after the request and after the answer leaves one message each', async (t) => {
  const { board, cli, reply } = await setup(t)
  board.t3.behave({ send: { isHeldAfter: true } })
  assert.equal(await cli('worker', ask), 'Q-1  open  Which color?\nThe orchestrator chat asks the user. Open no dialog.\nThe answer arrives in this thread. Do not wait for it.')
  await crashAfterArrival(board, CHAT)
  assert.equal((await board.notifications()).length, 1)
  reply()
  board.t3.behave({ send: { isHeldAfter: true } })
  assert.equal(await cli(CHAT, pass), 'Q-1  answered  Which color?  Answer: Blue\nThe board sends this answer to the thread that asked.')
  await crashAfterArrival(board, 'worker')
  await cli(CHAT, pass, 3)
  assert.deepEqual(board.t3.calls('send').map((args) => args[2]), [CHAT, 'worker'])
  assert.deepEqual(await board.notifications(), [])
})

async function migratedBoard(t: TestContext, settled: boolean) {
  const board = await Board.create(t, { timing: { dialogMs: 1 } })
  await board.kill('SIGTERM')
  renameSync(join(board.home, 'kanban.db'), join(board.home, 'empty.db'))
  const old = await openDatabase(board.home, MIGRATIONS.slice(0, 17))
  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  if (settled) board.t3.settle(CHAT)
  old.run(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, origin, label, created_at)
           VALUES ('phone', '', '', '', '', '')`)
  const time = new Date(Date.now() - 60_000).toISOString()
  old.run(`INSERT INTO projects (id, title, root, prefix, orchestrator_thread_id, updated_at)
           VALUES (?, 'Demo', '/tmp/demo', 'DEMO', ?, '')`, DEMO, CHAT)
  old.run('INSERT INTO threads (thread_id, chat_of, seen_at) VALUES (?, ?, ?)', CHAT, DEMO, time)
  old.run(`INSERT INTO questions (project_id, thread_id, question, context, options_json, blocking, status, created_at)
           VALUES (?, 'worker', 'Color?', '', '["Red","Blue"]', 1, 'open', ?)`, DEMO, time)
  old.run(`INSERT INTO sign_ins (name, project_id, reporter_id, note, dialog_thread_id, is_chat, asked_at)
           VALUES ('codex', ?, 'worker', '', ?, 1, ?), ('github', ?, 'other', '', 'other', 0, ?)`, DEMO, CHAT, time, DEMO, time)
  for (const news of ['wake', 'sign_in', 'sign_in_done', 'token_saver']) {
    old.run(`INSERT INTO messages (kind, project_id, news, ref, state, next_try_at, created_at, updated_at)
             VALUES ('board', ?, ?, ?, 'sent', '', '', '')`, DEMO, news, 'kb-' + news)
  }
  const rows = (db: Db) => db.all('SELECT * FROM messages ORDER BY id')
  const indexes = (db: Db) => db.all("SELECT sql FROM sqlite_master WHERE name IN ('messages_wakes', 'messages_sign_ins') ORDER BY name")
  const before = rows(old)
  const kept = indexes(old)
  assert.equal(kept.length, 2)
  old.close()
  const db = await openDatabase(board.home)
  assert.deepEqual(indexes(db), kept)
  assert.deepEqual(rows(db), before)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
  assert.deepEqual({ ...db.get<object>('SELECT dialog_thread_id, dialog_message_id, is_told, is_passed_on FROM questions') },
    { dialog_thread_id: null, dialog_message_id: null, is_told: 1, is_passed_on: 0 })
  assert.deepEqual(db.all<object>('SELECT dialog_thread_id, is_open, is_told FROM sign_ins ORDER BY name').map((r) => ({ ...r })), [
    { dialog_thread_id: CHAT, is_open: 1, is_told: 1 },
    { dialog_thread_id: '', is_open: 0, is_told: 1 },
  ])
  assert.deepEqual({ ...db.get<object>('SELECT * FROM sign_in_waiters') },
    { name: 'github', thread_id: 'other', project_id: DEMO, joined_at: time })
  db.close()
  await board.start()
  return board
}

for (const settled of [false, true]) {
  test(`version 18 keeps rows and indexes without sending anything for a ${settled ? 'settled' : 'live'} chat`, async (t) => {
    const board = await migratedBoard(t, settled)
    const entries = await board.agent<{ asker: { id: string } | null }[]>(CHAT, 'GET', '/agent/sign-ins')
    assert.deepEqual(entries.map((entry) => entry.asker?.id ?? null), [settled ? null : CHAT])
    assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM questions').count, 1)
    assert.deepEqual(await board.notifications(), [])
    assert.deepEqual(board.t3.calls('send'), [])
    assert.equal(board.row("SELECT 1 FROM messages WHERE state <> 'sent'"), undefined)
    assert.equal(board.row('SELECT 1 FROM push_jobs'), undefined)
  })
}

test('deleting a message or question clears its dialog and sign-in references', async (t) => {
  const db = await openDatabase(temporaryFolder(t))
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES (?, 'Demo', '/tmp/demo', 'DEMO', '')", DEMO)
  db.run(`INSERT INTO messages (kind, project_id, news, ref, state, next_try_at, created_at, updated_at)
          VALUES ('board', ?, 'questions', 'kb-ask', 'sent', '', '', '')`, DEMO)
  db.run(`INSERT INTO questions (project_id, thread_id, question, context, options_json, blocking, status, created_at, dialog_message_id)
          VALUES (?, 'worker', 'Color?', '', '["Red","Blue"]', 1, 'open', '', 1)`, DEMO)
  db.run(`INSERT INTO sign_ins (name, project_id, reporter_id, note, dialog_thread_id, is_chat, asked_at, question_number)
          VALUES ('codex', ?, 'worker', '', ?, 1, '', 1)`, DEMO, CHAT)
  db.run('DELETE FROM messages WHERE id = 1')
  assert.equal(db.get<{ dialog_message_id: number | null }>('SELECT dialog_message_id FROM questions')!.dialog_message_id, null)
  db.run('DELETE FROM questions WHERE number = 1')
  assert.equal(db.get<{ question_number: number | null }>('SELECT question_number FROM sign_ins')!.question_number, null)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
  db.close()
})

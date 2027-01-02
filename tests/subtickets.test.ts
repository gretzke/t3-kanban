import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveDue, archiveTicket, listArchive, restoreTicket } from '../src/server/archive.ts'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase, type Db } from '../src/server/db.ts'
import { addDoc } from '../src/server/docs.ts'
import { resolveDelivery, retryDelivery } from '../src/server/outbox.ts'
import { projectById } from '../src/server/projects.ts'
import { askQuestion } from '../src/server/questions.ts'
import { addTags } from '../src/server/tags.ts'
import {
  addComment,
  boardState,
  createTicket,
  deleteTicket,
  editTicket,
  getTicket,
  moveTicket,
  ticketByKey,
  type NewTicket,
} from '../src/server/tickets.ts'
import type { ChangeEvent, LookupResult, Project, SearchHit, TicketDetail, TicketSummary } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, settle, temporaryFolder, waitFor, type Response } from './harness.ts'

const DAY = 24 * 3_600_000
const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }
const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }

const keysOf = (tickets: { key: string }[]) => tickets.map(({ key }) => key)
const refusal = (response: Response) => [response.status, errorOf(response).message]

/** The domain functions without a server. DEMO and GARD are the projects. */
async function openApp(t: TestContext) {
  const home = temporaryFolder(t)
  const db = await openDatabase(home)
  for (const [id, prefix] of [['demo', 'DEMO'], ['garden', 'GARD']] as const) {
    db.run('INSERT INTO projects (id, title, root, prefix, updated_at) VALUES (?, ?, ?, ?, ?)', id, prefix, `/tmp/${id}`, prefix, '')
  }
  // T3 Code cannot be read, so the saved states of the chats stay.
  const t3db = { chatStates: () => null }
  const app = { home, config: loadConfig(home).config, db, t3db, log: () => {} } as unknown as App
  const create = (title: string, fields: Partial<NewTicket> = {}) =>
    createTicket(app, HUMAN, {
      clientId: null, projectId: 'demo', title, description: '', status: 'backlog', tags: [], mediaIds: [], claim: false, ...fields,
    }).key
  /** The changes that the open boards hear of. */
  const changesOf = (action: () => unknown): ChangeEvent => {
    const events: ChangeEvent[] = []
    db.onChange = (event) => events.push(event)
    action()
    assert.equal(events.length, 1)
    return { ...events[0]!, ...(events[0]!.ticketKeys ? { ticketKeys: events[0]!.ticketKeys.sort() } : {}) }
  }
  const archived = (text = '') => keysOf(listArchive(app, { projectId: null, tags: [], text, before: null }))
  return { app, create, changesOf, archived }
}

function rowsOf(db: Db): Record<string, unknown[]> {
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.all<Record<string, unknown>>(`SELECT * FROM ${name}`).map((row) => ({ ...row }))]),
  )
}

test('the migration keeps all rows, makes a backup and leaves a clean database', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 2))
  const statements = [
    "INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', 'a')",
    `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at, done_at, archived_at)
     VALUES (1, 'demo', 1, 'Open', 'todo', 0, 'human', 'a', 'b', 'c', NULL, NULL), (2, 'demo', 2, 'Old', 'done', 1.5, 'agent', 'a', 'b', 'c', 'd', 'e')`,
    "INSERT INTO tags VALUES (1, 'demo', 'ui')",
    'INSERT INTO ticket_tags VALUES (1, 1), (2, 1)',
    "INSERT INTO comments (id, ticket_id, author, body, created_at) VALUES (1, 1, 'human', 'Look', 'a'), (2, 2, 'agent', 'Done', 'a')",
    `INSERT INTO questions (number, project_id, thread_id, ticket_id, question, context, options_json, blocking, status, answer_option, created_at)
     VALUES (1, 'demo', 'chat', 1, 'Color?', '', '["Red","Blue"]', 0, 'answered', 1, 'a')`,
    `INSERT INTO media (id, name, file_name, mime, size, created_by, ticket_id, comment_id, question_id, preview, created_at)
     VALUES ('m1', 'a.txt', 'a.txt', 'text/plain', 1, 'human', 1, NULL, NULL, 'none', 'a'),
       ('m2', 'b.txt', 'b.txt', 'text/plain', 1, 'human', NULL, 1, NULL, 'none', 'a'),
       ('m3', 'c.txt', 'c.txt', 'text/plain', 1, 'agent', NULL, NULL, 1, 'none', 'a')`,
    `INSERT INTO messages (id, kind, project_id, question_number, ref, state, next_try_at, created_at, updated_at)
     VALUES (1, 'board', 'demo', NULL, 'kb-1', 'pending', 'a', 'a', 'a'), (2, 'answer', 'demo', 1, 'kb-2', 'sent', 'a', 'a', 'a')`,
    'INSERT INTO message_items (id, message_id, ticket_id, comment_id) VALUES (1, 1, 1, NULL), (2, 1, 1, 1)',
    `INSERT INTO notifications (id, kind, dedupe_key, project_id, ticket_id, title, body, created_at)
     VALUES (1, 'review', 'review:1:c', 'demo', 1, 'DEMO-1 Open', 'Ready', 'a')`,
    "INSERT INTO threads (thread_id, seen_at) VALUES ('chat', 'a')",
    "INSERT INTO settings VALUES ('archiveDoneDays', '9')",
    "INSERT INTO docs VALUES (1, 1, 'a'), (2, 2, 'a')",
    `INSERT INTO doc_versions (doc_number, version, title, body, author, created_at)
     VALUES (1, 1, 'Plan', 'One', 'agent', 'a'), (1, 2, 'Plan', 'Two', 'agent', 'b'), (2, 1, 'Why', 'So', 'human', 'a')`,
    "INSERT INTO commits (id, ticket_id, hash, subject, committed_at, created_at) VALUES (1, 2, 'a', 'Fix', 'a', 'a')",
    "INSERT INTO commit_files VALUES (1, 'a.ts')",
    "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, origin, label, created_at) VALUES (1, 'e', 'p', 'a', 'o', 'Phone', 'a')",
    "INSERT INTO push_jobs (subscription_id, notification_id, state, created_at) VALUES (1, 1, 'pending', 'a')",
  ]
  for (const statement of statements) old.run(statement)
  const before = rowsOf(old)
  assert.deepEqual(Object.keys(before).filter((table) => before[table]!.length === 0), [])
  old.close()

  const db = await openDatabase(home)
  const after = rowsOf(db)
  const added = { parent_id: null, start_at: null, priority: 'medium', standing_id: null, standing_version: null, draft_id: null, sub_project_id: null }
  before.tickets = before.tickets!.map((row) => ({ ...(row as object), ...added }))
  for (const table of ['questions', 'notifications']) {
    before[table] = before[table]!.map((row) => ({ ...(row as object), standing_id: null }))
  }
  before.questions = before.questions!.map((row) => ({ ...(row as object), dialog_thread_id: null, dialog_message_id: null, is_told: 1, is_passed_on: 0 }))
  before.push_jobs = before.push_jobs!.map((row) => ({ ...(row as object), is_direct: 0 }))
  // The ticket is not in Review.
  const [notification] = after.notifications as { deleted_at: string }[]
  assert.notEqual(notification!.deleted_at, null)
  before.notifications = before.notifications!.map((row) => ({ ...(row as object), deleted_at: notification!.deleted_at }))
  before.message_items = before.message_items!.map((row) => ({ ...(row as object), is_change: 0, is_moved: 0, is_obsolete: 0 }))
  before.messages = before.messages!.map((row, index) => ({ ...(row as object), news: index === 0 ? 'tickets' : null, body: null, from_dispatcher: 0, sub_project_id: null, receiver_sub_project_id: null, waiter_id: null, has_sign_in_rule: 0 }))
  before.projects = before.projects!.map((row) => ({ ...(row as object), dispatcher_thread_id: null, last_opened_at: null }))
  before.threads = before.threads!.map((row) => ({ ...(row as object), chat_state: 'live', chat_of: null, chat_sub_project_id: null }))
  Object.assign(before, { starts: [], chat_starts: [], agent_stalls: [], dispatchers: [], drafts: [], draft_media: [] })
  Object.assign(before, { standing_tasks: [], standing_versions: [], standing_runs: [], standing_news: [], sub_projects: [], sign_ins: [], sign_in_waiters: [] })
  assert.deepEqual(after, before)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
  assert.equal(db.get<{ integrity_check: string }>('PRAGMA integrity_check')!.integrity_check, 'ok')
  db.close()

  const [name, ...others] = readdirSync(join(home, 'backups'))
  assert.match(name!, /^kanban-v2-.+\.db$/)
  assert.deepEqual(others, [])
  const backup = new DatabaseSync(join(home, 'backups', name!), { readOnly: true })
  assert.equal(backup.prepare('PRAGMA user_version').get()!.user_version, 2)
  assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM tickets').get()!.count, 2)
  backup.close()
})

test('create with a parent on both routes, in the project of the parent', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { projectId: GARDEN, status: 'backlog' })
  const clientId = crypto.randomUUID()
  const fields = { clientId, projectId: GARDEN, parentKey: 'GP-1', status: 'done' }
  const first = await board.createTicket('By the user', fields)
  assert.deepEqual([first.key, first.parent, first.progress], ['GP-2', { key: 'GP-1', title: 'Parent' }, null])

  // Without a selector, a known thread and a project folder.
  const path = '/agent/tickets'
  const response = await board.agentRaw(null, 'POST', path, { title: 'By an agent', parentKey: 'gp-1' }, '')
  assert.equal(response.status, 201)
  const second = JSON.parse(response.body.toString()) as TicketDetail
  assert.deepEqual([second.key, second.projectId, second.parent?.key, second.createdBy], ['GP-3', GARDEN, 'GP-1', 'agent'])
  assert.equal(second.status, 'todo')
  const byCommand = await runCli(board.home, ['create', 'By the command', '--parent', 'GP-1', '--status', 'backlog'])
  assert.equal(byCommand.stdout, 'GP-4  backlog  By the command  (sub-ticket of GP-1)\n')
  assert.deepEqual(refusal(await board.agentRaw(null, 'POST', path, { title: 'x', parentKey: 'GP-1' }, 'DEMO')), [
    400, 'GP-1 is in another project',
  ])
  assert.equal((await board.agentRaw(null, 'POST', path, { title: 'x', parentKey: 'GP-1' }, 'GP')).status, 201)
  assert.equal((await board.agentRaw(null, 'POST', path, { title: 'x', parentKey: 7 }, 'GP')).status, 400)

  const parent = await board.ticket('GP-1')
  assert.deepEqual([parent.parent, parent.progress], [null, { done: 1, total: 4 }])
  assert.deepEqual(parent.subtickets.map(({ key, status }) => [key, status]), [
    ['GP-2', 'done'], ['GP-3', 'todo'], ['GP-4', 'backlog'], ['GP-5', 'todo'],
  ])
  assert.deepEqual(first.subtickets, [])

  // A repeated request comes before any check of the parent.
  await board.web('POST', '/api/tickets/GP-1/archive')
  assert.equal((await board.createTicket('By the user', fields)).key, 'GP-2')
})

test('each rule for a parent, for create and edit', async (t) => {
  const board = await Board.create(t)
  for (const title of ['Alone', 'Parent', 'Other', 'Archived']) await board.createTicket(title, { status: 'backlog' })
  await board.createTicket('Child', { status: 'backlog', parentKey: 'DEMO-2' })
  await board.createTicket('Child of the archived', { status: 'backlog', parentKey: 'DEMO-4' })
  await board.createTicket('Garden', { status: 'backlog', projectId: GARDEN })
  await board.web('POST', '/api/tickets/DEMO-4/archive')

  const creates: [string, number, string][] = [
    ['DEMO-99', 404, 'Ticket DEMO-99 does not exist'],
    ['', 400, '"parentKey" must not be empty'],
    ['GP-1', 400, 'GP-1 is in another project'],
    ['DEMO-5', 400, 'DEMO-5 is a sub-ticket of DEMO-2, so it cannot have sub-tickets'],
    ['DEMO-6', 400, 'DEMO-6 is a sub-ticket of DEMO-4, so it cannot have sub-tickets'],
    ['DEMO-4', 409, 'DEMO-4 is archived. Restore it first.'],
  ]
  for (const [parentKey, ...expected] of creates) {
    const body = { clientId: crypto.randomUUID(), projectId: DEMO, title: 'New', parentKey }
    assert.deepEqual(refusal(await board.webRaw('POST', '/api/tickets', body)), expected, parentKey)
    assert.deepEqual(refusal(await board.agentRaw('agent-1', 'POST', '/agent/tickets', body)), expected, parentKey)
  }
  const edits: [string, string | null, number, string][] = [
    ['DEMO-1', 'DEMO-99', 404, 'Ticket DEMO-99 does not exist'],
    ['DEMO-1', '', 400, '"parentKey" must not be empty'],
    ['DEMO-2', 'demo-2', 400, 'DEMO-2 cannot be its own parent'],
    ['DEMO-2', 'GP-1', 400, 'DEMO-2 and GP-1 are in different projects'],
    ['DEMO-1', 'DEMO-5', 400, 'DEMO-5 is a sub-ticket of DEMO-2, so it cannot have sub-tickets'],
    ['DEMO-2', 'DEMO-1', 400, 'DEMO-2 has sub-tickets, so it cannot become a sub-ticket'],
    ['DEMO-1', 'DEMO-4', 409, 'DEMO-4 is archived. Restore it first.'],
    ['DEMO-4', 'DEMO-1', 409, 'DEMO-4 is archived. Restore it first.'],
    ['DEMO-6', 'DEMO-1', 409, 'DEMO-6 is archived. Restore it first.'],
    ['DEMO-6', null, 409, 'DEMO-6 is archived. Restore it first.'],
  ]
  for (const [key, parentKey, ...expected] of edits) {
    const body = { title: 'Not saved', parentKey }
    assert.deepEqual(refusal(await board.webRaw('PATCH', `/api/tickets/${key}`, body)), expected, `${key} ${parentKey}`)
    assert.deepEqual(refusal(await board.agentRaw('agent-1', 'PATCH', `/agent/tickets/${key}`, body)), expected)
    assert.notEqual((await board.ticket(key)).title, 'Not saved')
  }
  assert.deepEqual(refusal(await board.agentRaw(null, 'GET', '/agent/tickets?parent=')), [400, '"parentKey" must not be empty'])
  // The value that it has is no change, also in the archive.
  for (const [key, parentKey] of [['DEMO-6', 'demo-4'], ['DEMO-4', null], ['DEMO-5', 'DEMO-2']] as const) {
    assert.equal((await board.webRaw('PATCH', `/api/tickets/${key}`, { parentKey })).status, 200, key)
  }
  assert.equal(board.row<{ next: number }>("SELECT next_number AS next FROM projects WHERE prefix = 'DEMO'").next, 7)
})

test('a changed parent and each change of a sub-ticket report the right tickets', async (t) => {
  const { app, create, changesOf } = await openApp(t)
  for (const title of ['First', 'Second', 'Child', 'Sibling']) create(title)
  const parentOf = (key: string) => getTicket(app, HUMAN, key).parent
  const counts = () => boardState(app, HUMAN).projects.find(({ id }) => id === 'demo')!.counts.backlog
  const setParent = (key: string, parentKey: string | null) => changesOf(() => editTicket(app, HUMAN, key, { parentKey }))
  assert.equal(counts(), 4)

  const added = setParent('DEMO-3', 'DEMO-1')
  assert.deepEqual([added.ticketKeys, added.topics.sort()], [['DEMO-1', 'DEMO-3'], ['projects', 'tickets']])
  assert.deepEqual([parentOf('DEMO-3'), counts()], [{ key: 'DEMO-1', title: 'First' }, 3])
  assert.deepEqual(setParent('DEMO-3', 'DEMO-2').ticketKeys, ['DEMO-1', 'DEMO-2', 'DEMO-3'])
  assert.deepEqual(parentOf('DEMO-3'), { key: 'DEMO-2', title: 'Second' })
  assert.deepEqual(setParent('DEMO-3', null).ticketKeys, ['DEMO-2', 'DEMO-3'])
  assert.deepEqual([parentOf('DEMO-3'), counts()], [null, 4])

  setParent('DEMO-3', 'DEMO-1')
  setParent('DEMO-4', 'DEMO-1')
  assert.deepEqual(changesOf(() => editTicket(app, HUMAN, 'DEMO-1', { title: 'New' })).ticketKeys, ['DEMO-1', 'DEMO-3', 'DEMO-4'])
  assert.deepEqual(changesOf(() => editTicket(app, HUMAN, 'DEMO-1', { description: 'x' })).ticketKeys, ['DEMO-1'])

  const question = { question: 'Ok?', context: '', options: ['Yes', 'No'], recommended: null, blocking: false, mediaIds: [] }
  const actions: Record<string, () => unknown> = {
    comment: () => addComment(app, HUMAN, 'DEMO-3', { clientId: null, body: 'Look', mediaIds: [] }),
    doc: () => addDoc(app, AGENT, 'DEMO-3', { title: 'Plan', body: 'Text' }),
    tag: () => addTags(app, AGENT, 'DEMO-3', ['ui']),
    question: () => askQuestion(app, AGENT, projectById(app, 'demo'), { ...question, ticketKey: 'DEMO-3' }),
    move: () => moveTicket(app, HUMAN, 'DEMO-3', { status: 'todo' }),
    delivery: () => {
      app.db.run("UPDATE messages SET state = 'uncertain'")
      resolveDelivery(app, HUMAN, app.db.get<{ id: number }>('SELECT id FROM messages')!.id)
    },
    delete: () => deleteTicket(app, HUMAN, 'DEMO-3', { force: false, subtickets: [] }),
  }
  for (const [name, action] of Object.entries(actions)) {
    assert.deepEqual(changesOf(action).ticketKeys, ['DEMO-1', 'DEMO-3'], name)
  }
})

test('an edit that changes nothing touches nothing', async (t) => {
  const { app, create } = await openApp(t)
  create('Parent')
  create('Part', { description: 'Text', parentKey: 'DEMO-1' })
  app.db.run("UPDATE tickets SET updated_at = 'before'")
  const events: ChangeEvent[] = []
  app.db.onChange = (event) => events.push(event)
  const edits = [{ parentKey: 'demo-1' }, { title: 'Part', description: 'Text', parentKey: 'DEMO-1' }, {}]
  for (const changes of edits) assert.equal(editTicket(app, HUMAN, 'DEMO-2', changes).updatedAt, 'before')
  assert.equal(editTicket(app, HUMAN, 'DEMO-1', { parentKey: null }).updatedAt, 'before')
  assert.equal(events.length, 0)
  assert.notEqual(editTicket(app, HUMAN, 'DEMO-2', { description: 'New' }).updatedAt, 'before')
  assert.deepEqual(events.map(({ ticketKeys }) => ticketKeys!.sort()), [['DEMO-1', 'DEMO-2']])
})

test('a retry reports the tickets that it takes out of the message', async (t) => {
  const { app, create, changesOf } = await openApp(t)
  create('Parent')
  create('Left Todo', { status: 'todo', parentKey: 'DEMO-1' })
  create('Stays', { status: 'todo' })
  app.db.run("UPDATE projects SET orchestrator_thread_id = 'chat'")
  app.db.run("UPDATE messages SET state = 'uncertain'")
  moveTicket(app, HUMAN, 'DEMO-2', { status: 'backlog' })
  const { delivery } = getTicket(app, HUMAN, 'DEMO-2')
  assert.equal(delivery!.state, 'uncertain')
  const changes = changesOf(() => retryDelivery(app, HUMAN, delivery!.id))
  assert.deepEqual(changes.ticketKeys, ['DEMO-1', 'DEMO-2', 'DEMO-3'])
  assert.equal(getTicket(app, HUMAN, 'DEMO-2').delivery, null)
})

test('the board has all sub-tickets, the columns and lists only the top level', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { status: 'done', tags: ['ui'] })
  await board.createTicket('Finished part', { status: 'done', parentKey: 'DEMO-1' })
  await board.createTicket('Open part', { status: 'review', parentKey: 'DEMO-1', tags: ['ui'] })
  await board.createTicket('Alone', { status: 'done' })
  const kanban = async (...args: string[]) => {
    const { code, stdout, stderr } = await runCli(board.home, args)
    assert.equal(code, 0, stderr)
    return stdout.trimEnd().split('\n')
  }

  const state = await board.state()
  assert.deepEqual(state.tickets.map(({ key, parent }) => [key, parent?.key]).sort(), [
    ['DEMO-1', undefined], ['DEMO-2', 'DEMO-1'], ['DEMO-3', 'DEMO-1'], ['DEMO-4', undefined],
  ])
  const { counts } = state.projects.find(({ id }) => id === DEMO)!
  assert.deepEqual([counts.done, counts.review], [2, 0])

  // A list of sub-tickets needs no project folder. It has the order of their creation and also those in Done.
  const lists: [string[], string[]][] = [
    [['--project', 'DEMO'], ['DEMO-1  done  Parent  #ui  1/2 sub-tickets done']],
    [['--project', 'DEMO', '--status', 'review'], ['No tickets.']],
    [['--parent', 'demo-1'], ['DEMO-2  done  Finished part', 'DEMO-3  review  Open part  #ui']],
    [['--parent', 'DEMO-1', '--status', 'done'], ['DEMO-2  done  Finished part']],
    [['--parent', 'DEMO-1', '--tag', 'ui'], ['DEMO-3  review  Open part  #ui']],
    [['--parent', 'DEMO-1', '--limit', '1'], ['DEMO-2  done  Finished part']],
    [['--parent', 'DEMO-4'], ['No tickets.']],
  ]
  await Promise.all(lists.map(async ([args, lines]) => assert.deepEqual(await kanban('list', ...args), lines, args.join(' '))))
  for (const other of ['--all', '--archived']) {
    const { code, stderr } = await runCli(board.home, ['list', '--parent', 'DEMO-1', other])
    assert.deepEqual([code, stderr], [2, 'Error: Use --parent without --all and --archived\n'])
  }

  const [shown, shownPart] = await Promise.all([kanban('show', 'DEMO-1'), kanban('show', 'DEMO-3')])
  assert.equal(shown[0], 'DEMO-1  done  Parent  #ui  1/2 sub-tickets done')
  const section = shown.indexOf('Sub-tickets:')
  assert.deepEqual(shown.slice(section + 1), ['  DEMO-2  done  Finished part', '  DEMO-3  review  Open part  #ui'])
  assert.deepEqual(shownPart.slice(0, 2), ['DEMO-3  review  Open part  #ui', 'Parent: DEMO-1  Parent'])

  await board.kill()
  board.t3.setProjects([{ id: GARDEN, title: 'Garden planner', root: '/tmp/garden' }])
  await board.start()
  const projects = async () => (await board.agent<Project[]>(null, 'GET', '/agent/projects')).map(({ prefix }) => prefix)
  assert.deepEqual(await projects(), ['DEMO', 'GP'])
  await board.move('DEMO-3', 'done')
  assert.deepEqual(await kanban('list', '--project', 'DEMO'), ['No tickets.'])
  assert.deepEqual(await projects(), ['GP'])

  await board.web('POST', '/api/tickets/DEMO-1/archive')
  assert.deepEqual(await kanban('list', '--project', 'DEMO', '--archived'), ['DEMO-1  done  Parent  #ui  2/2 sub-tickets done  (archived)'])
  assert.deepEqual(await kanban('list', '--parent', 'DEMO-1'), [
    'DEMO-2  done  Finished part  (archived)', 'DEMO-3  done  Open part  #ui  (archived)',
  ])
})

test('edit --parent sets and removes the parent', async (t) => {
  const board = await Board.create(t)
  for (const title of ['Parent', 'Part']) await board.createTicket(title, { status: 'backlog' })
  const edit = (...args: string[]) => runCli(board.home, ['edit', 'DEMO-2', ...args])
  assert.equal((await edit('--parent', 'DEMO-1')).stdout, 'DEMO-2  backlog  Part  (sub-ticket of DEMO-1)\n')
  assert.equal((await edit('--title', 'Piece')).stdout, 'DEMO-2  backlog  Piece  (sub-ticket of DEMO-1)\n')
  assert.equal((await edit('--parent', 'NONE')).stdout, 'DEMO-2  backlog  Piece\n')
  const empty = await edit()
  assert.deepEqual([empty.code, empty.stderr], [2, 'Error: Add --title, --description, --priority, --parent, --sub-project or --start-at\n'])
})

test('messages of the user name the parent, and a sub-ticket of an agent sends none', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 2000, quietMaxMs: 60_000 } })
  await board.registerChat()
  await board.createTicket('Shop', { status: 'backlog' })
  await board.agent('agent-1', 'POST', '/agent/tickets', { title: 'By an agent', parentKey: 'DEMO-1' })
  await board.createTicket('Cart', { parentKey: 'DEMO-1' })
  await board.createTicket('Alone')
  await board.comment('DEMO-3', 'Start here')
  await board.comment('DEMO-4', 'Then this')
  const [message] = await board.messages(1)
  const command = /`(.*) show <KEY>`/.exec(message!)![1]
  assert.equal(message, `New on the kanban board of Demo.

Tickets in Todo:
- DEMO-3 Cart (sub-ticket of DEMO-1 Shop)
- DEMO-4 Alone

Comment from the user on DEMO-3 (sub-ticket of DEMO-1):
Start here

Comment from the user on DEMO-4:
Then this

Read a ticket with \`${command} show <KEY>\`. The kanban board sent this message for the user.
Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.
Reference: ${board.firstRef()}`)

  // A new or removed parent is no news.
  await board.web('PATCH', '/api/tickets/DEMO-4', { parentKey: 'DEMO-1' })
  await board.web('PATCH', '/api/tickets/DEMO-4', { parentKey: null })
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM messages').count, 1)
})

test('a review of a sub-ticket is quiet, the parent never moves, and the command names open sub-tickets', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { status: 'backlog' })
  await board.createTicket('One', { status: 'backlog', parentKey: 'DEMO-1' })
  await board.createTicket('Two', { status: 'todo', parentKey: 'DEMO-1' })
  const kanban = async (...args: string[]) => {
    const { code, stdout, stderr } = await runCli(board.home, args, { thread: 'agent-1' })
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`)
    return stdout.trimEnd().split('\n')
  }
  /** The parent goes to Review, to Done and to the archive. */
  const finishParent = async (progress: string, ...more: string[]) => {
    const steps: [string[], string][] = [
      [['move', 'DEMO-1', 'review'], `DEMO-1  review  Parent  ${progress} sub-tickets done`],
      [['move', 'DEMO-1', 'done'], `DEMO-1  done  Parent  ${progress} sub-tickets done`],
      [['archive', 'DEMO-1'], `DEMO-1  done  Parent  ${progress} sub-tickets done  (archived)`],
    ]
    for (const [args, line] of steps) assert.deepEqual(await kanban(...args), [line, ...more])
  }
  await kanban('claim', 'DEMO-2')

  assert.deepEqual(await kanban('move', 'DEMO-1', 'todo'), ['DEMO-1  todo  Parent  0/2 sub-tickets done'])
  await finishParent('0/2', 'Open sub-tickets: DEMO-2 (in_progress), DEMO-3 (todo)')
  await kanban('restore', 'DEMO-1')
  const reviews = async () => (await board.notifications()).map(({ kind, ticketKey }) => [kind, ticketKey])
  // The parent left Review.
  assert.deepEqual(await reviews(), [])
  assert.deepEqual(await kanban('move', 'DEMO-2', 'review'), ['DEMO-2  review  One  (sub-ticket of DEMO-1)'])
  assert.deepEqual(await reviews(), [])

  await board.move('DEMO-1', 'in_progress')
  for (const key of ['DEMO-2', 'DEMO-3']) await kanban('move', key, 'done')
  const parent = await board.ticket('DEMO-1')
  assert.deepEqual([parent.status, parent.progress], ['in_progress', { done: 2, total: 2 }])
  await finishParent('2/2')
  // A sub-ticket still reports a question.
  await board.web('POST', '/api/tickets/DEMO-1/restore')
  await board.agent('agent-1', 'POST', '/agent/questions', { question: 'Ok?', options: ['Yes', 'No'], ticketKey: 'DEMO-2' })
  assert.deepEqual((await reviews())[0], ['question', 'DEMO-2'])
})

test('a ticket and its sub-tickets are archived and restored together', async (t) => {
  const { app, create, changesOf, archived } = await openApp(t)
  create('Parent', { status: 'review' })
  create('One', { status: 'done', parentKey: 'DEMO-1' })
  create('Two', { status: 'todo', parentKey: 'DEMO-1' })
  create('Neighbor', { status: 'todo' })
  const archive = 'DEMO-2 is a sub-ticket of DEMO-1. Archive DEMO-1, or remove the parent first.'
  const restore = 'DEMO-2 is a sub-ticket of DEMO-1. Restore DEMO-1.'
  const refuses = (action: () => unknown, message: string) => assert.throws(action, { code: 'conflict', message })
  const rows = () => app.db.all<{ time: string | null }>('SELECT archived_at AS time FROM tickets ORDER BY id').map(({ time }) => time)

  refuses(() => archiveTicket(app, HUMAN, 'DEMO-2'), archive)
  refuses(() => restoreTicket(app, HUMAN, 'DEMO-2'), restore)
  const changes = changesOf(() => archiveTicket(app, HUMAN, 'DEMO-1'))
  assert.deepEqual([changes.ticketKeys, changes.topics.includes('projects')], [['DEMO-1', 'DEMO-2', 'DEMO-3'], true])
  const [time, ...others] = rows()
  assert.notEqual(time, null)
  assert.deepEqual(others, [time, time, null])
  assert.deepEqual(archived(), ['DEMO-1'])
  assert.deepEqual(keysOf(boardState(app, HUMAN).tickets), ['DEMO-4'])
  refuses(() => archiveTicket(app, HUMAN, 'DEMO-2'), archive)
  refuses(() => restoreTicket(app, HUMAN, 'DEMO-2'), restore)

  app.db.run("UPDATE tickets SET done_at = '2020-01-01T00:00:00.000Z' WHERE number = 2")
  const restored = restoreTicket(app, HUMAN, 'DEMO-1')
  assert.deepEqual(rows(), [null, null, null, null])
  assert.deepEqual(restored.subtickets.map(({ status }) => status), ['done', 'todo'])
  assert.ok(restored.subtickets[1]!.position > getTicket(app, HUMAN, 'DEMO-4').position)
  const { done } = app.db.get<{ done: string }>('SELECT done_at AS done FROM tickets WHERE number = 2')!
  assert.ok(Date.parse(done) > Date.now() - DAY)
})

test('the timer waits for the sub-tickets', async (t) => {
  const { app, create, archived } = await openApp(t)
  const time = Date.parse('2030-01-31T12:00:00Z')
  const setAge = (key: string, days: number) =>
    app.db.run('UPDATE tickets SET done_at = ? WHERE id = ?', new Date(time - days * DAY).toISOString(), ticketByKey(app, key).id)
  const run = () => {
    archiveDue(app, new Date(time))
    return archived()
  }
  create('Open parent', { status: 'review' })
  create('Its part', { status: 'done', parentKey: 'DEMO-1' })
  create('Done parent', { status: 'done' })
  create('Old part', { status: 'done', parentKey: 'DEMO-3' })
  create('Open part', { status: 'review', parentKey: 'DEMO-3' })
  for (const key of ['DEMO-2', 'DEMO-3', 'DEMO-4']) setAge(key, 30)
  assert.deepEqual(run(), [])
  moveTicket(app, HUMAN, 'DEMO-5', { status: 'done' })
  setAge('DEMO-5', 6)
  assert.deepEqual(run(), [])
  setAge('DEMO-5', 7)
  assert.deepEqual(run(), ['DEMO-3'])
  const rows = app.db.all<{ number: number; time: string }>(
    'SELECT number, archived_at AS time FROM tickets WHERE archived_at NOT NULL ORDER BY number',
  )
  assert.deepEqual(rows.map((row) => [row.number, row.time]), [3, 4, 5].map((number) => [number, '2030-01-31T12:00:00.000Z']))
})

test('a Todo sub-ticket that was archived before its message is announced once after the restore', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { status: 'backlog' })
  await board.createTicket('Part', { parentKey: 'DEMO-1' })
  await board.web('POST', '/api/tickets/DEMO-1/archive')
  await board.registerChat()
  await settle()
  assert.equal(board.t3.messages(CHAT).length, 0)
  for (const action of ['restore', 'restore', 'archive', 'restore']) {
    await board.web('POST', `/api/tickets/DEMO-1/${action}`)
    await board.messages(1)
  }
  assert.match(board.t3.messages(CHAT)[0]!, /Tickets in Todo:\n- DEMO-2 Part \(sub-ticket of DEMO-1 Parent\)\n\nRead/)
})

test('the delete of a parent needs a confirmation and leaves nothing behind', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  board.t3.addThread({ id: 'agent-1', projectId: DEMO, title: 'Agent' })
  await board.createTicket('Other')
  const files = await Promise.all(['ticket', 'part', 'comment', 'question'].map((name) => board.upload(`${name}.txt`, name)))
  const [ofTicket, ofPart, ofComment, ofQuestion] = files.map(({ id }) => id)
  await board.createTicket('Parent', { status: 'backlog', mediaIds: [ofTicket] })
  await board.createTicket('Part', { parentKey: 'DEMO-2', mediaIds: [ofPart], tags: ['gone'] })
  const agent = (path: string, body: object) => board.agent('agent-1', 'POST', path, body)
  await agent('/agent/tickets/DEMO-3/docs', { title: 'Plan', body: 'Text' })
  const commit = { hash: 'a'.repeat(40), patchId: null, subject: 'Fix', committedAt: '2030-01-01T00:00:00Z', files: ['a.ts'] }
  await agent('/agent/tickets/DEMO-3/commits', { commits: [commit] })
  const question = { question: 'Ok?', options: ['Yes', 'No'], ticketKey: 'DEMO-3', mediaIds: [ofQuestion] }
  await agent('/agent/questions', question)
  // An open request in the thread keeps the answer pending.
  board.t3.setPending('agent-1', true)
  await board.web('POST', '/api/questions/Q-1/answer', { option: 0 })
  await board.comment('DEMO-3', 'From the user', { mediaIds: [ofComment] })
  const kanban = (...args: string[]) => runCli(board.home, ['delete', 'DEMO-2', '--yes', ...args])

  for (const force of ['', '?force=1']) {
    const refused = await board.webRaw('DELETE', `/api/tickets/DEMO-2${force}`)
    assert.deepEqual(refusal(refused), [409, 'DEMO-2 has sub-tickets: DEMO-3'])
  }
  const plain = await kanban()
  assert.deepEqual([plain.code, plain.stderr], [
    3, 'Error: DEMO-2 has sub-tickets: DEMO-3\nUse --subtickets to delete them too.\n',
  ])
  const undelivered = await kanban('--subtickets')
  assert.equal(undelivered.code, 3)
  assert.match(undelivered.stderr, /^Error: A message about DEMO-3 is not delivered yet\n/)
  assert.equal((await board.ticket('DEMO-2')).subtickets.length, 1)

  assert.equal((await kanban('--subtickets', '--force')).stdout, 'Deleted DEMO-2\n')
  const count = (table: string) => board.row<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).count
  const tables = ['tickets', 'comments', 'docs', 'doc_versions', 'commits', 'commit_files', 'tags', 'message_items', 'media']
  assert.deepEqual(tables.map(count), [1, 0, 0, 0, 0, 0, 0, 1, 1])
  const onDisk = () => files.filter(({ id }) => existsSync(join(board.home, 'media', id))).map(({ name }) => name)
  await waitFor('removed files', () => onDisk().length === 1)
  assert.deepEqual(onDisk(), ['question.txt'])
  const kept = await board.question('Q-1')
  assert.deepEqual([kept.ticketKey, kept.media.length, kept.delivery?.state], [null, 1, 'pending'])
  board.t3.setPending('agent-1', false)
  assert.match((await board.messages(1, 'agent-1'))[0]!, /\nAnswer: Yes\n/)
  await board.registerChat()
  assert.match((await board.messages(1))[0]!, /Tickets in Todo:\n- DEMO-1 Other\n\nRead/)
})

test('the refusal of a delete names up to 5 sub-tickets, and a Todo sub-ticket needs no force', async (t) => {
  const { app, create, changesOf } = await openApp(t)
  create('Parent')
  for (let number = 2; number <= 6; number++) create('Part', { parentKey: 'DEMO-1', status: 'todo' })
  const remove = (subtickets: 'all' | string[]) => deleteTicket(app, HUMAN, 'DEMO-1', { force: false, subtickets })
  const five = 'DEMO-1 has sub-tickets: DEMO-2, DEMO-3, DEMO-4, DEMO-5, DEMO-6'
  assert.throws(() => remove([]), { code: 'conflict', message: five, hint: 'Use --subtickets to delete them too.' })
  for (let number = 7; number <= 9; number++) create('Part', { parentKey: 'DEMO-1' })
  assert.throws(() => remove([]), { message: `${five} and 3 more` })
  const keys = Array.from({ length: 9 }, (_, index) => `DEMO-${index + 1}`)
  assert.deepEqual(changesOf(() => remove('all')).ticketKeys, keys)
  assert.equal(app.db.get<{ state: string }>('SELECT state FROM messages')!.state, 'cancelled')
})

test('a delete takes exactly the confirmed sub-tickets, also with force', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { status: 'backlog' })
  for (const title of ['One', 'Two', 'Three']) await board.createTicket(title, { status: 'backlog', parentKey: 'DEMO-1' })
  await board.createTicket('Alone', { status: 'backlog' })
  const remove = (keys: string) => board.webRaw('DELETE', `/api/tickets/DEMO-1?subtickets=${keys}`)
  const changed = 'The sub-tickets of DEMO-1 changed. It now has: DEMO-2, DEMO-3, DEMO-4'
  for (const keys of ['DEMO-2,DEMO-3', 'DEMO-2,DEMO-3,DEMO-4,DEMO-5', 'DEMO-2,DEMO-3,DEMO-5']) {
    for (const force of ['', '&force=1']) {
      const refused = await remove(keys + force)
      assert.deepEqual(refusal(refused), [409, changed], keys + force)
      assert.equal(errorOf(refused).hint, 'Read the ticket again before you delete it.')
    }
  }
  assert.equal((await board.state()).tickets.length, 5)

  await board.web('DELETE', '/api/tickets/DEMO-4')
  assert.equal((await remove('DEMO-2,DEMO-3,DEMO-4')).status, 409)
  assert.equal((await remove('DEMO-3,DEMO-2')).status, 204)
  assert.deepEqual(keysOf((await board.state()).tickets), ['DEMO-5'])

  const gone = await board.webRaw('DELETE', '/api/tickets/DEMO-5?subtickets=DEMO-2&force=1')
  assert.deepEqual(refusal(gone), [409, 'The sub-tickets of DEMO-5 changed. It now has none.'])
  assert.equal((await board.webRaw('DELETE', '/api/tickets/DEMO-5')).status, 204)
})

test('search, lookup and the search in the archive find sub-tickets and name the parent', async (t) => {
  const board = await Board.create(t)
  const agent = <T>(method: string, path: string, body?: object) => board.agent<T>('agent-1', method, path, body)
  await board.createTicket('Shop', { status: 'done', description: 'Prices' })
  await board.createTicket('Cart', { status: 'done', parentKey: 'DEMO-1', tags: ['ui'] })
  await board.createTicket('Alone', { status: 'done' })
  await agent('POST', '/agent/tickets/DEMO-2/comments', { body: 'The needle' })
  const commit = { hash: 'a'.repeat(40), patchId: null, subject: 'Fix', committedAt: '2030-01-01T00:00:00Z', files: ['a.ts'] }
  await agent('POST', '/agent/tickets/DEMO-2/commits', { commits: [commit] })

  const hits = await agent<SearchHit[]>('GET', '/agent/search?q=needle')
  assert.deepEqual(hits.map(({ kind, ticketKey, parentKey }) => [kind, ticketKey, parentKey]), [['comment', 'DEMO-2', 'DEMO-1']])
  assert.equal((await agent<SearchHit[]>('GET', '/agent/search?q=prices'))[0]!.parentKey, null)
  const { tickets } = await agent<LookupResult>('POST', '/agent/lookup', { path: 'a.ts' })
  assert.deepEqual(tickets.map(({ key, parent }) => [key, parent]), [['DEMO-2', { key: 'DEMO-1', title: 'Shop' }]])
  const inProject = { cwd: join(board.home, 'work/demo') }
  assert.equal(
    (await runCli(board.home, ['search', 'needle'], inProject)).stdout,
    'DEMO-2  comment  Cart  (sub-ticket of DEMO-1)\n  The needle\n',
  )
  assert.match(
    (await runCli(board.home, ['lookup', 'a'.repeat(40)], inProject)).stdout,
    /\nDEMO-2 {2}done {2}Cart {2}\(sub-ticket of DEMO-1\)\n/,
  )

  for (const key of ['DEMO-1', 'DEMO-3']) await board.web('POST', `/api/tickets/${key}/archive`)
  const find = async (query: string) => keysOf(await board.web<TicketSummary[]>('GET', `/api/archive?${query}`))
  assert.deepEqual(await find(''), ['DEMO-3', 'DEMO-1'])
  assert.deepEqual(await find('q=needle'), ['DEMO-1'])
  assert.deepEqual(await find('q=needle%20prices%20cart'), ['DEMO-1'])
  assert.deepEqual(await find('q=needle%20alone'), [])
  assert.deepEqual(await find('tag=ui'), [])
})

/** Tickets with a comment and a doc each, without the slow path through the domain functions. */
function fill(app: App, tickets: { parent: number | null; archivedAt: string | null }[]): void {
  app.db.tx(() => {
    for (const [index, { parent, archivedAt }] of tickets.entries()) {
      const id = index + 1
      app.db.run(
        `INSERT INTO tickets (id, project_id, number, title, description, status, position, created_by, created_at, updated_at,
           status_changed_at, done_at, archived_at, parent_id)
         VALUES (:id, 'demo', :id, 'Some title', 'Some words', 'done', :id, 'human', '', '', '', '', :archived, :parent)`,
        { id, archived: archivedAt, parent },
      )
      app.db.run("INSERT INTO comments (ticket_id, author, body, created_at) VALUES (?, 'human', 'A comment', '')", id)
      app.db.run("INSERT INTO docs (number, ticket_id, created_at) VALUES (?, ?, '')", id, id)
      app.db.run(
        `INSERT INTO doc_versions (doc_number, version, title, body, author, created_at)
         VALUES (?, 1, 'Plan', 'The plan', 'agent', '')`,
        id,
      )
    }
  })
}

function timesOf(count: number, action: () => unknown): number[] {
  return Array.from({ length: count }, () => {
    const start = performance.now()
    action()
    return performance.now() - start
  }).sort((a, b) => a - b)
}

test('a search without a hit in 2000 archived parents with 4000 sub-tickets takes less than 1 s', async (t) => {
  const { app, archived } = await openApp(t)
  fill(app, Array.from({ length: 6000 }, (_, index) => ({
    parent: index % 3 === 0 ? null : index - (index % 3) + 1,
    archivedAt: '2030-01-01',
  })))
  assert.equal(archived('plan').length, 50)
  assert.deepEqual(archived('absent'), [])
  // The best of three, so that other work on the Mac does not count.
  const [best] = timesOf(3, () => archived('absent'))
  t.diagnostic(`${best!.toFixed(0)} ms`)
  assert.ok(best! < 1000, `${best} ms`)
})

test('the state of a board with 300 tickets and 200 sub-tickets', async (t) => {
  const { app } = await openApp(t)
  fill(app, Array.from({ length: 500 }, (_, index) => ({ parent: index < 300 ? null : index - 299, archivedAt: null })))
  const { tickets, projects } = boardState(app, HUMAN)
  assert.equal(tickets.length, 500)
  assert.equal(tickets.filter(({ progress }) => progress?.total === 1).length, 200)
  assert.equal(projects[0]!.counts.done, 300)
  t.diagnostic(`median ${timesOf(21, () => boardState(app, HUMAN))[10]!.toFixed(1)} ms`)
})

test('two threads claim two sub-tickets of one parent at the same time', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Parent', { status: 'backlog' })
  for (const title of ['One', 'Two']) await board.createTicket(title, { parentKey: 'DEMO-1' })
  const claim = (thread: string, key: string) => board.agentRaw(thread, 'POST', `/agent/tickets/${key}/claim`)
  const claims = await Promise.all([claim('agent-1', 'DEMO-2'), claim('agent-2', 'DEMO-3')])
  assert.deepEqual(claims.map(({ status }) => status), [200, 200])
  assert.equal((await claim('agent-2', 'DEMO-2')).status, 409)
  const { status, thread, subtickets } = await board.ticket('DEMO-1')
  assert.deepEqual([status, thread], ['backlog', null])
  assert.deepEqual(subtickets.map((ticket) => ticket.thread?.id), ['agent-1', 'agent-2'])
})

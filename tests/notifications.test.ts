import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket, restoreTicket } from '../src/server/archive.ts'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase, type Db } from '../src/server/db.ts'
import {
  boardCounts,
  deleteNotification,
  listNotifications,
  notifyStandingFailed,
  readNotifications,
} from '../src/server/notifications.ts'
import { projectById } from '../src/server/projects.ts'
import { newKeyPair } from '../src/server/push-crypto.ts'
import { createPush, type Push } from '../src/server/push.ts'
import { answerQuestion, askQuestion, askStandingQuestion, withdrawQuestion } from '../src/server/questions.ts'
import { endStanding, pause } from '../src/server/standing.ts'
import { insertStart, makeLate } from '../src/server/starts.ts'
import { claimTicket, createTicket, deleteTicket, moveTicket, ticketByKey } from '../src/server/tickets.ts'
import { localTime } from '../src/shared/time.ts'
import { Board, DEMO, errorOf, temporaryFolder, waitFor } from './harness.ts'
import { HOUR, MINUTE, ScheduleApp, until } from './schedule-app.ts'
import { StandingApp } from './standing-app.ts'

/* A notification exists only while its reason exists. */

const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }
const PHONE = 'https://web.push.apple.com/abc'

const receiver = () => ({ p256dh: newKeyPair().publicKey, auth: randomBytes(16).toString('base64url') })

/** The notifications of an app, with a phone that gets the pushes. */
class Inbox {
  readonly app: App
  readonly push: Push
  topics: string[] = []
  sent = 0

  constructor(app: App) {
    this.app = app
    this.push = createPush(app, async () => {
      this.sent++
      return { status: 201, reason: null, retryAfter: null }
    }, async () => false)
    this.push.subscribe(HUMAN, 'http://127.0.0.1:4999', { endpoint: PHONE, keys: receiver(), label: 'Phone' })
    const report = app.db.onChange
    app.db.onChange = (event) => {
      this.topics.push(...event.topics)
      report(event)
    }
  }

  get ids(): number[] {
    return listNotifications(this.app).map(({ id }) => id)
  }

  get titles(): string[] {
    return listNotifications(this.app).map(({ title }) => title)
  }

  get unread(): number {
    return boardCounts(this.app).unreadNotifications
  }

  get jobs(): string[] {
    return this.app.db.all<{ state: string }>('SELECT state FROM push_jobs ORDER BY id').map(({ state }) => state)
  }

  /** One unread notification, and a push that waits. */
  checkOne(what: string): number {
    assert.deepEqual([this.ids.length, this.unread, this.jobs.at(-1)], [1, 1, 'pending'], what)
    this.topics = []
    return this.ids[0]!
  }

  async checkGone(what: string): Promise<void> {
    assert.deepEqual([this.ids, this.unread], [[], 0], what)
    assert.ok(this.topics.includes('notifications'), `${what}: no change was reported`)
    await this.sendAll()
    assert.equal(this.sent, 0, `${what}: a push was sent`)
  }

  async sendAll(): Promise<void> {
    this.push.pump()
    await until('the pushes', () => !this.jobs.includes('pending'))
  }
}

function create(app: App, title: string, fields: { parentKey?: string; status?: 'backlog' | 'todo' } = {}): string {
  return createTicket(app, AGENT, {
    clientId: null,
    projectId: DEMO,
    title,
    description: '',
    status: 'backlog',
    tags: [],
    mediaIds: [],
    claim: false,
    ...fields,
  }).key
}

/** The agent claims a new ticket and moves it to Review. */
function review(app: App, title: string): string {
  const key = create(app, title)
  claimTicket(app, AGENT, key, false)
  moveTicket(app, AGENT, key, { status: 'review' })
  return key
}

const move = (actor: Actor, status: 'backlog' | 'todo' | 'in_progress' | 'done') => (app: App, key: string) =>
  void moveTicket(app, actor, key, { status })

const WAYS_OUT: Record<string, (app: App, key: string) => void> = {
  'agent moves to todo': move(AGENT, 'todo'),
  'agent moves to backlog': move(AGENT, 'backlog'),
  'agent moves to done': move(AGENT, 'done'),
  'user moves to todo': move(HUMAN, 'todo'),
  'user moves to backlog': move(HUMAN, 'backlog'),
  'user moves to in_progress': move(HUMAN, 'in_progress'),
  'user moves to done': move(HUMAN, 'done'),
  'its thread claims it': (app, key) => void claimTicket(app, AGENT, key, false),
  'user archives it': (app, key) => void archiveTicket(app, HUMAN, key),
  'agent archives it': (app, key) => void archiveTicket(app, AGENT, key),
  'user deletes it': (app, key) => deleteTicket(app, HUMAN, key, { force: false, subtickets: [] }),
}

for (const [way, leave] of Object.entries(WAYS_OUT)) {
  test(`a ready ticket leaves Review and its notification goes: ${way}`, async (t) => {
    const { app } = await ScheduleApp.open(t)
    const inbox = new Inbox(app)
    const key = review(app, 'Ready')
    inbox.checkOne(way)
    leave(app, key)
    await inbox.checkGone(way)
  })
}

test('a read notification of a review goes too, and one of another ticket stays', async (t) => {
  const { app } = await ScheduleApp.open(t)
  const inbox = new Inbox(app)
  // The keys review:1: and review:10: must not match each other.
  const keys = Array.from({ length: 10 }, (_, index) => review(app, `Part ${index + 1}`))
  readNotifications(app, HUMAN, 'all')
  moveTicket(app, HUMAN, keys[0]!, { status: 'done' })
  assert.deepEqual(inbox.titles, keys.slice(1).map((key, index) => `${key} Part ${index + 2}`).reverse())
})

test('a ticket that comes back to Review by an agent has one new notification', async (t) => {
  const world = await ScheduleApp.open(t)
  const { app } = world
  const inbox = new Inbox(app)
  const key = review(app, 'Again')
  let last = inbox.checkOne('first')
  const checkNew = (what: string, jobs: number) => {
    const id = inbox.checkOne(what)
    assert.ok(id > last, what)
    assert.equal(inbox.jobs.length, jobs, what)
    last = id
  }

  world.advance(MINUTE)
  moveTicket(app, HUMAN, key, { status: 'in_progress' })
  moveTicket(app, AGENT, key, { status: 'review' })
  checkNew('second', 2)

  deleteNotification(app, HUMAN, last)
  assert.deepEqual(inbox.ids, [])
  world.advance(MINUTE)
  moveTicket(app, AGENT, key, { status: 'todo' })
  moveTicket(app, AGENT, key, { status: 'review' })
  checkNew('after the user deleted one', 3)

  archiveTicket(app, HUMAN, key)
  assert.deepEqual(inbox.ids, [])
  restoreTicket(app, AGENT, key)
  checkNew('restore by an agent', 4)
  archiveTicket(app, AGENT, key)
  restoreTicket(app, AGENT, key)
  checkNew('second restore by an agent', 5)

  archiveTicket(app, AGENT, key)
  restoreTicket(app, HUMAN, key)
  assert.deepEqual([inbox.ids, inbox.jobs.length], [[], 5])
  await inbox.sendAll()
  assert.equal(inbox.sent, 0)
})

test('a move inside Review keeps the notification', async (t) => {
  const { app } = await ScheduleApp.open(t)
  const inbox = new Inbox(app)
  const [first, second] = [review(app, 'First'), review(app, 'Second')]
  const { ids } = inbox
  moveTicket(app, HUMAN, second, { status: 'review', before: first })
  moveTicket(app, HUMAN, second, { status: 'review', before: null })
  moveTicket(app, AGENT, first, { status: 'review' })
  assert.deepEqual([inbox.ids, inbox.unread], [ids, 2])
})

test('a sub-ticket never has a notification of a review', async (t) => {
  const { app } = await ScheduleApp.open(t)
  const inbox = new Inbox(app)
  const parent = create(app, 'Parent')
  const key = create(app, 'Part', { parentKey: parent })
  moveTicket(app, AGENT, key, { status: 'review' })
  assert.deepEqual(inbox.ids, [])
  for (const actor of [AGENT, HUMAN]) {
    archiveTicket(app, actor, parent)
    restoreTicket(app, actor, parent)
    assert.deepEqual(inbox.ids, [])
  }
  moveTicket(app, HUMAN, key, { status: 'todo' })
  moveTicket(app, AGENT, key, { status: 'review' })
  assert.deepEqual([inbox.ids, inbox.jobs], [[], []])
})

const QUESTION = { question: 'Which colour?', context: '', options: ['Red', 'Blue'], recommended: null, ticketKey: null, blocking: false, mediaIds: [] }

test('an answered or withdrawn question has no notification, and an open one keeps it', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  world.world.t3.addThread({ id: 'agent-1', projectId: DEMO, title: 'Agent' })
  const inbox = new Inbox(app)
  const task = world.create()
  world.start(task)
  assert.deepEqual(inbox.ids, [])
  const ask = (question: string) => askQuestion(app, AGENT, projectById(app, DEMO), { ...QUESTION, question }).key
  const [answered, withdrawn, open] = [ask('Answered?'), ask('Withdrawn?'), ask('Open?')]
  const ofTask = askStandingQuestion(app, world.row(task), { ...QUESTION, question: 'Of the task?' })
  const all = [`Q-${ofTask} Of the task?`, `${open} Open?`, `${withdrawn} Withdrawn?`, `${answered} Answered?`]
  assert.deepEqual(inbox.titles, all)

  answerQuestion(app, HUMAN, answered, { option: 0 })
  assert.deepEqual(inbox.titles, all.slice(0, 3))
  await withdrawQuestion(app, AGENT, withdrawn, null)
  assert.deepEqual(inbox.titles, all.slice(0, 2))
  endStanding(app, task)
  assert.deepEqual([inbox.titles, inbox.unread], [[`${open} Open?`], 1])
  await inbox.sendAll()
  assert.equal(inbox.sent, 1)
  // The answer goes out in the background. Its send must end before the database closes.
  await until('the answer', () => app.db.get("SELECT 1 FROM messages WHERE state = 'sent'") !== undefined)
  await world.world.deliver()
})

const TAKEN: Record<string, (app: App, key: string) => void> = {
  claim: (app, key) => void claimTicket(app, AGENT, key, false),
  move: move(HUMAN, 'backlog'),
  archive: (app, key) => void archiveTicket(app, HUMAN, key),
  delete: (app, key) => deleteTicket(app, HUMAN, key, { force: true, subtickets: [] }),
}

test('a late start has no notification after a claim, a move, an archive or a delete', async (t) => {
  const world = await ScheduleApp.open(t)
  const { app } = world
  const inbox = new Inbox(app)
  for (const [way, take] of Object.entries(TAKEN)) {
    const key = create(app, 'Late', { status: 'todo' })
    const { id } = ticketByKey(app, key)
    app.db.tx(() => {
      insertStart(app, id, world.now())
      makeLate(app, id)
    })
    inbox.checkOne(way)
    take(app, key)
    await inbox.checkGone(way)
  }
})

test('a standing task that started or ended has no notification', async (t) => {
  const world = await StandingApp.open(t, false)
  const { app } = world
  const inbox = new Inbox(app)
  let runId = 0
  const fail = (key: string) =>
    app.db.tx(() => {
      const task = world.row(key)
      pause(app, task.id, 'board', 'failures')
      notifyStandingFailed(app, { ...task, name: 'Watch the shop' }, ++runId, 3, 'Paused')
    })
  for (const finish of [(key: string) => void world.start(key), (key: string) => void endStanding(app, key)]) {
    const waiting = world.create()
    inbox.checkOne('approval')
    finish(waiting)
    await inbox.checkGone('approval')

    const failed = world.create()
    world.start(failed)
    fail(failed)
    inbox.checkOne('failed')
    finish(failed)
    await inbox.checkGone('failed')
  }
})

test('the limit of the day is told once, and goes after midnight or a start', async (t) => {
  const world = await StandingApp.open(t)
  const { worker } = world
  const inbox = new Inbox(world.app)
  worker.answer({ result: { result: 'done', log: 'Did it' } })
  const midnight = new Date()
  midnight.setHours(24, 0, 0, 0)
  world.world.advance(midnight.getTime() + 9 * HOUR - Date.now())
  worker.news('v1')
  const key = await world.started({ maxStartsPerDay: 1, intervalMinutes: 60 })
  worker.news('v2')
  await world.pass(HOUR)
  assert.deepEqual(inbox.titles, ['S-1 Watch the shop'])

  const rows = () => world.app.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM notifications WHERE dedupe_key GLOB 'standing-limit:*'")!.count
  world.start(key)
  await world.idle()
  await world.pass(HOUR)
  assert.deepEqual([inbox.ids, rows(), worker.calls.length], [[], 1, 1])

  // The day can have 23 or 25 hours.
  const days = [1, 2].map((days) => new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() + days).getTime())
  await world.pass(days[0]! - Date.now())
  assert.equal(worker.calls.length, 2)
  worker.news('v3')
  await world.pass(HOUR)
  assert.deepEqual([inbox.ids.length, rows()], [1, 2])
  await world.pass(days[1]! - Date.now() - 1000)
  assert.equal(inbox.ids.length, 1)
  inbox.topics = []
  await world.pass(1000)
  assert.deepEqual(inbox.ids, [])
  assert.ok(inbox.topics.includes('notifications'))
})

/** Its reason, whether the notification stays, and its key. */
type Row = [reason: string, stays: boolean, key: string, about?: { ticket?: number; question?: number; task?: number }]

const [OLD, NEW] = ['2030-01-01T08:00:00.000Z', '2030-01-02T08:00:00.000Z']
const DELETED = '2030-01-03T08:00:00.000Z'

const ROWS: Row[] = [
  ['the ticket left Review and came back, the first time', false, `review:1:${OLD}`, { ticket: 1 }],
  ['the ticket left Review and came back, the last time', true, `review:1:${NEW}`, { ticket: 1 }],
  ['the ticket is done', false, `review:2:${OLD}`, { ticket: 2 }],
  ['the ticket is archived in Review', false, `review:3:${NEW}`, { ticket: 3 }],
  ['the question is open', true, 'question:1', { question: 1 }],
  ['the question is answered', false, 'question:2', { question: 2 }],
  ['the question is withdrawn', false, 'question:3', { question: 3 }],
  ['the message waits', true, 'delivery:1:0', { ticket: 4 }],
  ['the message failed after a retry', true, 'delivery:2:1', { ticket: 4 }],
  ['the message is uncertain', true, 'delivery:3:0', { ticket: 2 }],
  ['the message is on its way', true, 'delivery:4:0', { ticket: 4 }],
  ['the message is cancelled', false, 'delivery:5:0', { ticket: 4 }],
  ['the message is sent', false, 'delivery:12:0', { ticket: 4 }],
  ['the message is gone', false, 'delivery:99:0', { ticket: 4 }],
  ['only archived tickets were left', false, 'archived:7', { ticket: 3 }],
  ['nobody took the ticket', true, `start:4:${NEW}`, { ticket: 4 }],
  ['an earlier start', false, `start:4:${OLD}`, { ticket: 4 }],
  ['somebody took the ticket', false, `start:5:${NEW}`, { ticket: 5 }],
  ['the task runs', false, 'standing-approval:1:1', { task: 1 }],
  ['the draft waits', true, 'standing-approval:2:1', { task: 2 }],
  ['the first round of approvals', false, 'standing-approval:3:1', { task: 3 }],
  ['the last round of approvals', true, 'standing-approval:3:2', { task: 3 }],
  ['the task ended', false, 'standing-approval:5:1', { task: 5 }],
  ['the task runs again after failures', false, 'standing-failed:1', { task: 1 }],
  ['the first round of failures', false, 'standing-failed:2', { task: 3 }],
  ['the last round of failures, before a change', true, 'standing-failed:3', { task: 3 }],
  ['the task is paused after failures', true, 'standing-failed:4', { task: 4 }],
  ['the task ended after failures', false, 'standing-failed:5', { task: 5 }],
  ['the first round of failed checks', false, 'standing-failed:6', { task: 6 }],
  ['the last round of failed checks', true, 'standing-failed:7', { task: 6 }],
  ['the limit of the day', true, 'standing-limit:1:2030-01-02', { task: 1 }],
  ['the limit of a task that ended', false, 'standing-limit:5:2030-01-02', { task: 5 }],
  ['a key that the server does not know', true, 'other:1', { ticket: 4 }],
]

function insertReasons(db: Db): void {
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const tickets = { 1: 'review', 2: 'done', 3: 'review', 4: 'todo', 5: 'in_progress' }
  for (const [id, status] of Object.entries(tickets)) {
    db.run(
      `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at, archived_at)
       VALUES (:id, 'demo', :id, 'Ticket', :status, 0, 'agent', '', '', :changed, :archived)`,
      { id: Number(id), status, changed: NEW, archived: id === '3' ? NEW : null },
    )
  }
  db.run('INSERT INTO starts (ticket_id, due_at) VALUES (4, ?)', NEW)
  for (const [index, status] of ['open', 'answered', 'withdrawn'].entries()) {
    db.run(
      `INSERT INTO questions (number, project_id, thread_id, question, context, options_json, blocking, status, created_at)
       VALUES (?, 'demo', 'agent-1', 'Which?', '', '["A","B"]', 0, ?, '')`,
      index + 1,
      status,
    )
  }
  const messages = { 1: 'pending', 2: 'failed', 3: 'uncertain', 4: 'sending', 5: 'cancelled', 12: 'sent' }
  for (const [id, state] of Object.entries(messages)) {
    db.run(
      `INSERT INTO messages (id, kind, project_id, ref, state, next_try_at, created_at, updated_at, news)
       VALUES (?, 'board', 'demo', ?, ?, '', '', '', 'tickets')`,
      Number(id),
      `kb-${id}`,
      state,
    )
  }
  const tasks: [string, number, number | null, string | null, string | null][] = [
    ['active', 1, 1, null, null],
    ['draft', 1, null, null, null],
    ['paused', 2, 1, 'board', 'change'],
    ['paused', 1, 1, 'board', 'failures'],
    ['ended', 1, null, null, null],
    ['paused', 1, 1, 'board', 'failures'],
  ]
  for (const [index, [state, version, approved, by, reason]] of tasks.entries()) {
    db.run(
      `INSERT INTO standing_tasks (id, project_id, state, version, approved_version, paused_by, pause_reason, created_at, updated_at)
       VALUES (?, 'demo', ?, ?, ?, ?, ?, '', '')`,
      index + 1,
      state,
      version,
      approved,
      by,
      reason,
    )
    for (let number = 1; number <= version; number++) {
      db.run("INSERT INTO standing_versions VALUES (?, ?, '{}', 'agent', NULL, '', NULL)", index + 1, number)
    }
  }
  const runs: [number, 'check' | 'worker'][] = [[1, 'worker'], [3, 'worker'], [3, 'worker'], [4, 'worker'], [5, 'worker'], [6, 'check'], [6, 'check']]
  for (const [index, [task, kind]] of runs.entries()) {
    db.run("INSERT INTO standing_runs (id, standing_id, version, kind, started_at) VALUES (?, ?, 1, ?, '')", index + 1, task, kind)
  }
}

for (const isRead of [false, true]) {
  test(`the update hides the ${isRead ? 'read' : 'unread'} notifications whose reason is over`, async (t) => {
    const home = temporaryFolder(t)
    writeFileSync(join(home, 'push-key.json'), JSON.stringify(newKeyPair()))
    const old = await openDatabase(home, MIGRATIONS.slice(0, 10))
    insertReasons(old)
    const { p256dh, auth } = receiver()
    old.run(
      `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, origin, label, created_at)
       VALUES (1, ?, ?, ?, 'http://127.0.0.1:4999', 'Phone', '')`,
      PHONE,
      p256dh,
      auth,
    )
    const time = new Date().toISOString()
    // The user deleted the last one before the update, so it keeps its time.
    const rows: Row[] = [...ROWS, ['deleted by the user', false, 'review:2:deleted', { ticket: 2 }]]
    for (const [reason, , key, { ticket = null, question = null, task = null } = {}] of rows) {
      const id = old.insert(
        `INSERT INTO notifications (kind, dedupe_key, project_id, ticket_id, question_number, standing_id, title, body, created_at, read_at, deleted_at)
         VALUES (?, ?, 'demo', ?, ?, ?, ?, '', ?, ?, ?)`,
        question === null ? 'review' : 'question',
        key,
        ticket,
        question,
        task,
        reason,
        time,
        isRead ? time : null,
        key.endsWith('deleted') ? DELETED : null,
      )
      old.run(
        "INSERT INTO push_jobs (subscription_id, notification_id, state, next_try_at, created_at) VALUES (1, ?, 'pending', ?, ?)",
        id,
        time,
        time,
      )
    }
    old.close()

    const db = await openDatabase(home)
    t.after(() => db.close())
    const app = { home, db, config: loadConfig(home).config, log: () => {} } as unknown as App
    const expected = ROWS.filter(([, stays]) => stays).map(([reason]) => reason)
    assert.deepEqual(listNotifications(app).map(({ title }) => title).reverse(), expected)
    assert.equal(boardCounts(app).unreadNotifications, isRead ? 0 : expected.length)
    const all = db.all<{ title: string; deleted_at: string | null; dedupe_key: string }>('SELECT * FROM notifications ORDER BY id')
    assert.deepEqual(all.map(({ dedupe_key: key }) => key), rows.map(([, , key]) => key))
    assert.equal(all.at(-1)!.deleted_at, DELETED)
    for (const { title, deleted_at: at } of all.slice(0, -1)) {
      if (at !== null) assert.ok(at >= time && at === new Date(at).toISOString(), `${title}: ${at}`)
    }

    let sent = 0
    const push = createPush(app, async () => {
      sent++
      return { status: 201, reason: null, retryAfter: null }
    }, async () => false)
    push.tick()
    const jobs = () => db.all<{ title: string; state: string }>('SELECT title, state FROM push_jobs j JOIN notifications n ON n.id = j.notification_id ORDER BY n.id')
    await waitFor('the pushes', () => jobs().every(({ state }) => state !== 'pending'))
    assert.equal(jobs().length, rows.length)
    assert.deepEqual(jobs().filter(({ state }) => state !== 'skipped').map(({ title }) => title), isRead ? [] : expected)
    assert.equal(sent, isRead ? 0 : expected.length)
  })
}

test('a delete of a notification that just ended is no error, and an unknown id is one', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Ready', { status: 'in_progress' })
  await board.agent('agent-1', 'POST', `/agent/tickets/${key}/move`, { status: 'review' })
  const [notification] = await board.notifications()
  await board.move(key, 'done')
  const counts = { openQuestions: 0, unreadNotifications: 0 }
  assert.deepEqual(await board.web('DELETE', `/api/notifications/${notification!.id}`), counts)
  const response = await board.webRaw('DELETE', '/api/notifications/999')
  assert.equal(response.status, 404)
  assert.equal(errorOf(response).message, 'This notification does not exist')
})

test('the start of the server ends the limit of yesterday before its push goes out', async (t) => {
  const board = await Board.create(t)
  await board.kill()
  const db = new DatabaseSync(join(board.home, 'kanban.db'))
  const now = new Date()
  const { p256dh, auth } = receiver()
  // This server would use the real push services, but it refuses this address before a request.
  db.prepare("INSERT INTO push_subscriptions VALUES (1, 'https://localhost/abc', ?, ?, 'http://127.0.0.1', 'Phone', '', NULL, NULL)").run(p256dh, auth)
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12)
  for (const [index, day] of [yesterday, now].entries()) {
    db.prepare(
      `INSERT INTO notifications (id, kind, dedupe_key, project_id, title, body, created_at)
       VALUES (?, 'question', ?, ?, 'S-1 Watch the shop', '', ?)`,
    ).run(index + 1, `standing-limit:1:${localTime(day).slice(0, 10)}`, DEMO, now.toISOString())
    db.prepare("INSERT INTO push_jobs (subscription_id, notification_id, state, next_try_at, created_at) VALUES (1, ?, 'pending', ?, ?)")
      .run(index + 1, now.toISOString(), now.toISOString())
  }
  db.close()

  await board.start()
  const states = () => board.row<{ states: string }>('SELECT group_concat(state) AS states FROM (SELECT state FROM push_jobs ORDER BY id)').states
  await waitFor('the pushes', () => !states().includes('pending'))
  assert.equal(states(), 'skipped,failed')
  assert.deepEqual((await board.notifications()).map(({ id }) => id), [2])
})

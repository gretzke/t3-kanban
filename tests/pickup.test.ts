import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Board, DEMO, settle, waitFor } from './harness.ts'

test('a human ticket in Todo starts one thread with the start message', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Fix the "login" $(page)')
  const threadId = await board.startedThread(key)
  await settle()
  assert.equal(board.t3.threads().length, 1)
  assert.equal(board.t3.thread(threadId)!.title, `${key} Fix the "login" $(page)`)
  const [message] = board.t3.messages(threadId)
  assert.match(message!, new RegExp(`^Work on ticket ${key} from the user's kanban board\\.`))
  assert.match(message!, new RegExp(`${board.home}/bin/kanban claim ${key}`))
  assert.doesNotMatch(message!, /login/)
})

test('a move from Backlog to Todo starts one thread, Backlog starts none', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Later', { status: 'backlog' })
  await settle()
  assert.equal(board.t3.calls('start').length, 0)
  await board.move(key, 'todo')
  await board.startedThread(key)
  await board.move(key, 'todo', { before: null })
  await settle()
  assert.equal(board.t3.calls('start').length, 1)
})

test('the same clientId twice makes one ticket and one start', async (t) => {
  const board = await Board.create(t)
  const fields = { clientId: crypto.randomUUID() }
  const [first, second] = await Promise.all([board.createTicket('Once', fields), board.createTicket('Once', fields)])
  assert.equal(first.key, second.key)
  await board.startedThread(first.key)
  await settle()
  assert.equal((await board.state()).tickets.length, 1)
  assert.equal(board.t3.calls('start').length, 1)
})

test('the start uses the default model of the config, but not if the project has its own', async (t) => {
  const model = { provider: 'claudeAgent', model: 'demo-model', options: { effort: 'low' } }
  const projects = [
    { id: 'plain', title: 'Plain', root: '/tmp/plain' },
    { id: 'own', title: 'Own', root: '/tmp/own', defaultModel: { instanceId: 'x', model: 'y' } },
  ]
  const board = await Board.create(t, { config: { defaultModel: model }, projects })
  const plain = await board.createTicket('A', { projectId: 'plain' })
  const own = await board.createTicket('B', { projectId: 'own' })
  await board.startedThread(plain.key)
  await board.startedThread(own.key)
  const argsOf = (project: string) => board.t3.calls('start').find((args) => args[2] === project)!.join(' ')
  assert.match(argsOf('plain'), /--provider claudeAgent --model demo-model --option effort=low --json$/)
  assert.doesNotMatch(argsOf('own'), /--provider|--model/)
})

const CRASHES = {
  'before the thread exists': { beforeMs: 1500 },
  'between the thread and the end of the t3 command': { afterMs: 1500 },
}

for (const [moment, behavior] of Object.entries(CRASHES)) {
  test(`SIGKILL ${moment}: one thread after the restart`, async (t) => {
    const board = await Board.create(t)
    board.t3.behave({ start: behavior })
    const { key } = await board.createTicket('Crash')
    await waitFor('t3 call', () => board.t3.calls('start').length === 1)
    if ('afterMs' in behavior) await waitFor('thread', () => board.t3.threads().length === 1)
    await board.kill()
    board.t3.behave({})
    await board.start()
    await checkOneThread(board, key)
  })
}

test('SIGKILL after the end of the t3 command and before the save: one thread after the restart', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { afterMs: 700 } })
  const { key } = await board.createTicket('Crash')
  await waitFor('thread', () => board.t3.threads().length === 1)
  // A stopped server cannot save the result of the command.
  process.kill(board.pid, 'SIGSTOP')
  await sleep(1200)
  await board.kill()
  assert.equal(board.row<{ state: string }>('SELECT state FROM pickups').state, 'starting')
  await board.start()
  await checkOneThread(board, key)
})

test('SIGKILL of the server and of the t3 command before the thread exists: started again', async (t) => {
  const board = await Board.create(t, { timing: { t3CallMs: 4000 } })
  board.t3.behave({ start: { beforeMs: 60_000 } })
  const { key } = await board.createTicket('Crash')
  await waitFor('t3 call', () => board.t3.calls('start').length === 1)
  await board.kill()
  board.t3.behave({})
  await board.start()
  await checkOneThread(board, key)
  assert.equal(board.t3.calls('start').length, 2)
})

async function checkOneThread(board: Board, key: string): Promise<void> {
  const threadId = await board.startedThread(key)
  await settle()
  assert.deepEqual(
    board.t3.threads().map((thread) => thread.thread_id),
    [threadId],
  )
}

test('the slot limit holds, in board order, and each way to end frees a slot', async (t) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 2 } })
  const keys: string[] = []
  for (const title of ['1', '2', '3', '4', '5', '6', '7']) {
    keys.push((await board.createTicket(title, { status: 'backlog' })).key)
  }
  const [k1, k2, k3, k4, k5, k6, k7] = keys as [string, string, string, string, string, string, string]
  await board.move(k1, 'todo')
  await board.startedThread(k1)
  await board.move(k2, 'todo')
  await board.startedThread(k2)
  for (const key of [k3, k4, k5, k6]) await board.move(key, 'todo')
  await board.move(k7, 'todo', { before: k3 })
  await settle()
  assert.equal(board.t3.threads().length, 2)
  assert.equal((await board.ticket(k7)).pickup!.state, 'queued')

  await board.move(k1, 'review')
  await board.startedThread(k7)
  await settle()
  assert.equal(board.t3.threads().length, 3)

  await board.move(k2, 'backlog')
  await board.startedThread(k3)
  await board.move(k7, 'done')
  await board.startedThread(k4)
  board.t3.setStatus((await board.ticket(k3)).thread!.id, 'completed')
  await board.startedThread(k5)
  assert.equal((await board.ticket(k3)).thread!.state, 'ended')
  await settle()
  assert.equal((await board.ticket(k6)).pickup!.state, 'queued')
  await board.webRaw('DELETE', `/api/tickets/${k4}`)
  await board.startedThread(k6)
})

test('maxRunningPerProject 0 turns the pickup off', async (t) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 0 } })
  const { key } = await board.createTicket('Wait')
  await settle()
  assert.equal((await board.ticket(key)).pickup!.state, 'queued')
  assert.equal(board.t3.calls('start').length, 0)
})

test('an agent ticket in Todo and an agent move to Todo start and send nothing', async (t) => {
  const board = await Board.create(t)
  const created = await board.agent<{ key: string }>('agent-1', 'POST', '/agent/tickets', { title: 'By agent' })
  const moved = await board.createTicket('By human', { status: 'backlog' })
  await board.agent('agent-1', 'POST', `/agent/tickets/${moved.key}/move`, { status: 'todo' })
  await settle()
  for (const key of [created.key, moved.key]) assert.equal((await board.ticket(key)).pickup, null)
  assert.equal(board.t3.calls('start').length + board.t3.calls('send').length, 0)
})

test('a change of the status or a claim cancels a queued pickup', async (t) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 0 } })
  const moved = await board.createTicket('Moved')
  const claimed = await board.createTicket('Claimed')
  assert.equal((await board.move(moved.key, 'backlog')).pickup!.state, 'cancelled')
  const path = `/agent/tickets/${claimed.key}/claim`
  await board.agent('agent-1', 'POST', path)
  assert.equal((await board.ticket(claimed.key)).pickup!.state, 'cancelled')
})

test('a failed start shows on the ticket, makes one notification, and a retry works', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { fail: 'before' } })
  const { key } = await board.createTicket('Fails')
  const failed = await board.ticketWhere(key, 'failed', ({ pickup }) => pickup?.state === 'failed')
  assert.equal(failed.pickup!.error, 'fake start failed before the effect')
  const notifications = await board.notifications()
  assert.deepEqual(
    notifications.map(({ kind, ticketKey, title, body }) => ({ kind, ticketKey, title, body })),
    [
      {
        kind: 'pickup_failed',
        ticketKey: key,
        title: `${key} Fails`,
        body: 'Could not start: fake start failed before the effect',
      },
    ],
  )
  board.t3.behave({})
  await board.web('POST', `/api/tickets/${key}/start`)
  await checkOneThread(board, key)
  assert.equal((await board.webRaw('POST', `/api/tickets/${key}/start`)).status, 409)
})

test('an error of the t3 command after the start adopts the thread', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { fail: 'after' } })
  const { key } = await board.createTicket('Unclear')
  await checkOneThread(board, key)
  assert.equal((await board.notifications()).length, 0)
})

test('a retry adopts a thread that appeared after the failure', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { fail: 'before' } })
  const { key } = await board.createTicket('Late')
  await board.ticketWhere(key, 'failed', ({ pickup }) => pickup?.state === 'failed')
  board.t3.behave({})
  board.t3.addThread({ id: 'late-thread', projectId: DEMO, title: `${key} Late` })
  await board.web('POST', `/api/tickets/${key}/start`)
  assert.equal(await board.startedThread(key), 'late-thread')
  assert.equal(board.t3.calls('start').length, 1)
})

test('a start that cannot be checked stays open and does not stop another project', async (t) => {
  const board = await Board.create(t)
  board.t3.behave({ start: { fail: 'before' }, list: { fail: 'before' } })
  const stuck = await board.createTicket('Stuck')
  await board.ticketWhere(stuck.key, 'checking', ({ pickup }) => /^Checking whether/.test(pickup?.error ?? ''))
  await board.kill()
  board.t3.behave({ list: { fail: 'before' } })
  await board.start()
  const other = await board.createTicket('Other', { projectId: 'project-garden' })
  await board.startedThread(other.key)
  assert.equal((await board.ticket(stuck.key)).pickup!.state, 'starting')
  board.t3.behave({})
  await board.startedThread(stuck.key)
})

test('a project that is archived in T3 Code fails the pickup', async (t: TestContext) => {
  const board = await Board.create(t, { config: { maxRunningPerProject: 1 } })
  const { key } = await board.createTicket('Archived', { status: 'backlog' })
  await board.kill()
  board.t3.setProjects([{ id: DEMO, title: 'Demo', root: '/tmp/demo', archived: true }])
  await board.start()
  await board.move(key, 'todo')
  const failed = await board.ticketWhere(key, 'failed', ({ pickup }) => pickup?.state === 'failed')
  assert.equal(failed.pickup!.error, 'The project is archived or deleted in T3 Code')
  assert.equal((await board.state()).projects.find((project) => project.id === DEMO)!.hidden, true)
})

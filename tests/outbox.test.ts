import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { boardMessage, shellWord } from '../src/server/messages.ts'
import { Board, CHAT, DEMO, REPO, settle } from './harness.ts'

const LONG_QUIET = { quietMs: 60_000, quietMaxMs: 60_000 }

const agentMove = (board: Board, key: string, status: string) =>
  board.agent('agent-1', 'POST', `/agent/tickets/${key}/move`, { status })

test('only chat.ts starts a thread, and only t3-cli.ts has the command', () => {
  const sources = readdirSync(join(REPO, 'src'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'))
  const filesWith = (pattern: RegExp) =>
    sources.filter((name) => pattern.test(readFileSync(join(REPO, 'src', name), 'utf8'))).sort()
  assert.deepEqual(filesWith(/\[\s*['"`]start['"`]/), ['server/t3-cli.ts'])
  // The other two have the word as the name of a stall.
  assert.deepEqual(filesWith(/['"`]start['"`]/), ['server/db.ts', 'server/stalls.ts', 'server/t3-cli.ts'])
  assert.deepEqual(filesWith(/\.startThread\b/), ['server/chat.ts'])
  assert.equal(readFileSync(join(REPO, 'src/server/chat.ts'), 'utf8').match(/\.startThread\b/g)!.length, 1)
  const bundle = readFileSync(join(REPO, 'dist/server.mjs'), 'utf8')
  assert.equal(bundle.match(/\[\s*['"`]start['"`]/g)!.length, 1)
  assert.equal(bundle.match(/\.startThread\b/g)!.length, 1)
})

test('the text of a board message', () => {
  const tickets = [
    { key: 'DEMO-12', title: 'Fix the login', parent: null, standing: null, priority: 'medium' as const },
    { key: 'DEMO-13', title: 'Add a dark icon', parent: null, standing: null, priority: 'medium' as const },
  ]
  const comments = [
    { key: 'DEMO-7', parent: null, body: 'Two\nlines', paths: ['/data/a.jpg'] },
    { key: 'DEMO-8', parent: null, body: '', paths: ['/data/b.jpg'] },
  ]
  assert.equal(
    boardMessage('kanban', 'Demo', { urgent: [], tickets, comments }, 'kb-1'),
    `New on the kanban board of Demo.

Tickets in Todo:
- DEMO-12 Fix the login
- DEMO-13 Add a dark icon

Comment from the user on DEMO-7:
Two
lines
Attached files:
- /data/a.jpg

Comment from the user on DEMO-8:
Attached files:
- /data/b.jpg

Read a ticket with \`kanban show <KEY>\`. The kanban board sent this message for the user.
Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.
Reference: kb-1`,
  )
  assert.doesNotMatch(boardMessage('kanban', 'Demo', { urgent: [], tickets: [], comments }, 'kb-1'), /Tickets in Todo/)
  assert.equal(shellWord('/opt/kanban_1.0/bin-x/kanban'), '/opt/kanban_1.0/bin-x/kanban')
  assert.equal(shellWord("/Users/you/it's here/kanban"), "'/Users/you/it'\\''s here/kanban'")
})

test('tickets that the user puts into Todo reach the chat once, actions of agents do not', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const created = await board.createTicket('Created')
  await board.messages(1)
  const moved = await board.createTicket('Moved', { status: 'backlog' })
  await board.move(moved.key, 'todo')
  const messages = await board.messages(2)
  assert.match(messages[0]!, /Tickets in Todo:\n- DEMO-1 Created\n\nRead a ticket with/)
  assert.match(messages[1]!, /Tickets in Todo:\n- DEMO-2 Moved\n\nRead a ticket with/)
  assert.match(messages[1]!, /\nReference: kb-[0-9a-f]{12}$/)
  assert.equal((await board.ticket(moved.key)).delivery!.state, 'sent')

  await board.move(created.key, 'todo', { before: null })
  await board.agent('agent-1', 'POST', '/agent/tickets', { title: 'By an agent' })
  await board.agent('agent-1', 'POST', '/agent/tickets/DEMO-3/comments', { body: 'Note' })
  await agentMove(board, moved.key, 'backlog')
  await agentMove(board, moved.key, 'todo')
  await board.messages(2)
})

test('a comment of the user goes out from any column with its files, a repeated request once', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const { key } = await board.createTicket('Talk', { status: 'done' })
  const media = await board.upload('photo.jpg', 'not really a photo')
  const clientId = crypto.randomUUID()
  await board.comment(key, 'Look at this', { clientId, mediaIds: [media.id] })
  await board.comment(key, 'Look at this', { clientId, mediaIds: [media.id] })
  await board.agent(CHAT, 'POST', `/agent/tickets/${key}/comments`, { body: 'I looked' })
  const [message] = await board.messages(1)
  const path = join(board.home, 'media', media.id, 'photo.jpg')
  assert.ok(message!.includes(`Comment from the user on ${key}:\nLook at this\nAttached files:\n- ${path}\n\n`), message)
  assert.deepEqual(
    (await board.ticket(key)).comments.map((comment) => [comment.author, comment.delivery?.state ?? null]),
    [
      ['human', 'sent'],
      ['agent', null],
    ],
  )
})

test('a repeated request for a new ticket gives the same ticket and one message', async (t) => {
  const board = await Board.create(t)
  await board.registerChat()
  const clientId = crypto.randomUUID()
  const first = await board.createTicket('Once', { clientId })
  assert.equal((await board.createTicket('Once', { clientId })).key, first.key)
  assert.match((await board.messages(1))[0]!, /Tickets in Todo:\n- DEMO-1 Once\n\nRead/)
  assert.equal((await board.createTicket('Once', { clientId })).key, first.key)
  await board.messages(1)
})

test('close tickets and comments share one message, a later one gets its own', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 3000, quietMaxMs: 60_000 } })
  await board.registerChat()
  for (const title of ['One', 'Two', 'Three']) await board.createTicket(title)
  await board.comment('DEMO-2', 'Do this first')
  const [message] = await board.messages(1)
  assert.match(message!, /- DEMO-1 One\n- DEMO-2 Two\n- DEMO-3 Three\n\nComment from the user on DEMO-2:\nDo this first\n/)
  await board.createTicket('Four')
  assert.match((await board.messages(2))[1]!, /Tickets in Todo:\n- DEMO-4 Four\n\nRead/)
})

test('a comment on a Backlog ticket and its move to Todo share one message', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 2000, quietMaxMs: 60_000 } })
  await board.registerChat()
  const { key } = await board.createTicket('Ready', { status: 'backlog' })
  await board.comment(key, 'Please start')
  await board.move(key, 'todo')
  const [message] = await board.messages(1)
  assert.match(message!, /- DEMO-1 Ready\n\nComment from the user on DEMO-1:\nPlease start\n/)
})

test('new items do not delay a message for longer than the maximum', async (t) => {
  const board = await Board.create(t, { timing: { quietMs: 60_000, quietMaxMs: 1000 } })
  await board.registerChat()
  await board.createTicket('One')
  await board.createTicket('Two')
  await board.messages(1)
})

test('without a chat the messages wait, and a registration sends them, 20 items in each', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  for (let number = 1; number <= 21; number++) await board.createTicket(`Ticket ${number}`)
  const { key, delivery } = await board.ticket('DEMO-1')
  assert.deepEqual(delivery, { id: 1, state: 'pending', reason: 'no_orchestrator', error: null })
  const retry = await board.webRaw('POST', '/api/deliveries/1/retry')
  assert.equal(retry.status, 409)
  assert.equal((await board.webRaw('DELETE', `/api/tickets/${key}`)).status, 204)

  board.t3.addThread({ id: CHAT, projectId: DEMO, title: 'Chat' })
  await board.agent(CHAT, 'POST', '/agent/orchestrator', { userAsked: true })
  const messages = await board.messages(2)
  assert.deepEqual(
    messages.map((message) => message.match(/^- DEMO-/gm)!.length),
    [19, 1],
  )
})

test('a replaced chat hands its waiting messages over', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  await board.registerChat()
  await board.createTicket('For the new chat')
  await board.web('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: null })
  await settle()
  assert.equal((await board.ticket('DEMO-1')).delivery!.reason, 'no_orchestrator')
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  await board.agent('second', 'POST', '/agent/orchestrator', { userAsked: true })
  await board.messages(1, 'second')
  assert.equal(board.t3.messages(CHAT).length, 0)
})

test('a message that arrived late at the old chat does not go to the new one', async (t) => {
  const board = await Board.create(t, { timing: { retry1Ms: 60_000 } })
  await board.registerChat()
  board.t3.behave({ send: { fail: 'before' } })
  const { key } = await board.createTicket('Late')
  await board.ticketDelivery(key, 'failed once', ({ state, error }) => state === 'pending' && error !== null)
  board.t3.behave({})
  board.t3.addMessage(CHAT, `Reference: ${board.firstRef()}`)
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  await board.agent('second', 'POST', '/agent/orchestrator', { replace: true, userAsked: true })
  await board.ticketState(key, 'sent')
  assert.equal(board.t3.messages('second').length, 0)
})

test('a ticket that leaves Todo or is claimed before the send is not in the message', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  for (const title of ['Stays', 'Moved', 'Claimed', 'Deleted']) await board.createTicket(title)
  await board.move('DEMO-2', 'backlog')
  await board.agent('agent-1', 'POST', '/agent/tickets/DEMO-3/claim')
  await board.web('DELETE', '/api/tickets/DEMO-4')
  await board.registerChat()
  const [message] = await board.messages(1)
  assert.match(message!, /Tickets in Todo:\n- DEMO-1 Stays\n\nRead/)
})

test('a message whose only ticket is gone is not sent', async (t) => {
  const board = await Board.create(t, { timing: LONG_QUIET })
  await board.createTicket('Moved')
  await board.move('DEMO-1', 'done')
  await board.registerChat()
  await settle()
  assert.equal(board.t3.calls('send').length, 0)
  assert.equal(board.row<{ state: string }>('SELECT state FROM messages').state, 'cancelled')
})

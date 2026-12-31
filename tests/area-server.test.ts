import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { SubProject } from '../src/shared/types.ts'
import { Board, CHAT, DEMO, settle, waitFor } from './harness.ts'

/** A server that is killed, in a project that has the sub-project Web with its own chat. */

const WEB = 'web-chat'

async function openBoard(t: TestContext): Promise<{ board: Board; web: number }> {
  const board = await Board.create(t)
  await board.registerChat()
  board.t3.addThread({ id: WEB, projectId: DEMO, title: 'Web' })
  const body = { clientId: crypto.randomUUID(), name: 'Web', responsibility: 'All pages', chat: { threadId: WEB } }
  const { id } = await board.web<SubProject>('POST', `/api/projects/${DEMO}/sub-projects`, body)
  // The one about the new sub-project, and the one about the role.
  await Promise.all([board.messages(1), board.messages(1, WEB)])
  await waitFor('no open message', () => board.row<{ open: number }>("SELECT COUNT(*) AS open FROM messages WHERE state <> 'sent'").open === 0)
  return { board, web: id }
}

/** The messages about tickets. The first message of each chat is about the new sub-project. */
const newsOf = (board: Board, thread: string) => board.t3.messages(thread).slice(1)
const count = (texts: string[], part: string) => texts.join('\n').split(part).length - 1

/** The t3 command that runs during the kill goes on, so its message can still arrive. */
for (const [moment, { behavior, isLost }] of Object.entries({
  'before the message arrives': { behavior: { beforeMs: 1500 }, isLost: false },
  'after the message arrived': { behavior: { afterMs: 1500 }, isLost: false },
  'and the message never arrives': { behavior: { beforeMs: 1500, fail: 'before' as const }, isLost: true },
})) {
  for (const isToWeb of [true, false]) {
    test(`a ticket goes ${isToWeb ? 'to Web' : 'back to main'} during the send, then SIGKILL, ${moment}`, async (t) => {
      const { board, web } = await openBoard(t)
      const [from, to] = isToWeb ? [CHAT, WEB] : [WEB, CHAT]
      const sends = board.t3.calls('send').length
      board.t3.behave({ send: behavior })
      const { key } = await board.createTicket('Table', isToWeb ? {} : { subProjectId: web })
      await board.comment(key, 'With a shadow')
      await waitFor('the send', () => board.t3.calls('send').length > sends)
      if ('afterMs' in behavior) await waitFor('the message', () => newsOf(board, from!).length === 1)
      await board.web('PATCH', `/api/tickets/${key}`, { subProjectId: isToWeb ? web : null })
      await board.kill()
      board.t3.behave({})
      await board.start()
      await waitFor('the ticket', () => count(newsOf(board, to!), `- ${key} Table`) === 1)
      await board.ticketState(key, 'sent')
      await settle()
      const got = (thread: string) => [count(newsOf(board, thread), `- ${key} Table`), count(newsOf(board, thread), 'With a shadow')]
      // A comment is read once in the project, but each receiver has to know its ticket.
      assert.deepEqual([got(from!), got(to!)], isLost ? [[0, 0], [1, 1]] : [[1, 1], [1, 0]])
    })
  }
}

test('both chats are settled: all waits also after SIGKILL, and goes out once to the chat that is open again', async (t) => {
  const { board, web } = await openBoard(t)
  board.t3.settle(CHAT)
  board.t3.settle(WEB)
  await waitFor('two settled chats', async () => {
    const project = (await board.state()).projects.find(({ id }) => id === DEMO)!
    return project.orchestrator === null && project.subProjects[0]!.orchestrator === null
  })
  const { key } = await board.createTicket('Table', { subProjectId: web })
  const expectWaiting = async () => {
    const { state, reason, error } = (await board.ticket(key)).delivery!
    assert.deepEqual([state, reason, error], ['pending', 'no_orchestrator', 'The orchestrator chat of Web is settled in T3 Code.'])
  }
  await settle()
  await expectWaiting()
  await board.kill()
  await board.start()
  await settle()
  await expectWaiting()

  board.t3.settle(WEB, false)
  await waitFor('the ticket', () => count(newsOf(board, WEB), `- ${key} Table`) === 1)
  board.t3.settle(CHAT, false)
  await settle()
  await settle()
  assert.deepEqual([newsOf(board, CHAT), newsOf(board, WEB).length], [[], 1])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { refreshChats } from '../src/server/outbox.ts'
import { listProjects, projectById } from '../src/server/projects.ts'
import { askQuestion, askStandingQuestion, getQuestion } from '../src/server/questions.ts'
import { createStanding } from '../src/server/standing.ts'
import type { Question, TicketSummary, Topic } from '../src/shared/types.ts'
import { linkedChat } from '../web/logic.ts'
import { agentIn, AreaApp } from './area-app.ts'
import { DEMO } from './harness.ts'

/** The link "Chat" of a ticket or a question goes to the chat in which the user talks. */

const input = (ticketKey: string | null) => ({
  question: 'Which color?',
  options: ['Red', 'Blue'],
  context: '',
  recommended: null,
  ticketKey,
  blocking: false,
  mediaIds: [],
})

const ask = (a: AreaApp, thread: string, ticketKey: string | null = null) =>
  askQuestion(a.app, agentIn(thread), projectById(a.app, DEMO), input(ticketKey)).key

/** What the page has after it loaded again. The server looks at the chats each 10 seconds. */
function link(a: AreaApp, item: TicketSummary | Question) {
  refreshChats(a.app)
  return linkedChat(item, listProjects(a.app))
}

const ofTicket = (a: AreaApp, key: string) => link(a, a.ticket(key))?.id ?? null
const ofQuestion = (a: AreaApp, key: string) => link(a, getQuestion(a.app, HUMAN, key))?.id ?? null

function topicsOf(a: AreaApp, change: () => void): Topic[] {
  const { onChange } = a.app.db
  const topics: Topic[] = []
  a.app.db.onChange = (event) => {
    topics.push(...event.topics)
    onChange(event)
  }
  change()
  a.app.db.onChange = onChange
  return topics
}

test('a ticket of the main part that a dispatcher claimed has the main chat', async (t) => {
  const a = await AreaApp.open(t)
  a.addDispatcher(null)
  const key = a.create(null)
  a.claim(key, 'main-d')
  assert.equal(ofTicket(a, key), 'main')
  assert.equal(a.ticket(key).thread?.id, 'main-d')
})

test('a ticket of a sub-project has the chat of the sub-project', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  assert.equal(ofTicket(a, key), 'web')
  a.claim(key)
  assert.equal(ofTicket(a, key), 'web')
})

test('without a chat of the sub-project it is the main chat', async (t) => {
  const a = await AreaApp.open(t, [null])
  const key = a.create('Web')
  a.claim(key)
  assert.equal(ofTicket(a, key), 'main')
})

test('without any chat it is the claiming thread, or none', async (t) => {
  const a = await AreaApp.open(t, [])
  const key = a.create('Web')
  assert.equal(ofTicket(a, key), null)
  a.claim(key)
  assert.equal(ofTicket(a, key), 'worker')
})

test('a settled chat counts, an archived one does not', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  a.claim(key)
  a.settle('web')
  assert.equal(ofTicket(a, key), 'web')
  a.settle('web', false)
  a.end('web')
  assert.equal(ofTicket(a, key), 'main')
  a.end('main')
  assert.equal(ofTicket(a, key), 'worker')
})

test('the link follows another chat and a move to another sub-project', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  const question = ask(a, 'worker', key)
  const both = () => [ofTicket(a, key), ofQuestion(a, question)]
  assert.deepEqual(both(), ['web', 'web'])
  a.register('Web', 'old')
  assert.deepEqual(both(), ['old', 'old'])
  assert.ok(topicsOf(a, () => a.give(key, 'Api')).includes('questions'))
  assert.deepEqual(both(), ['api', 'api'])
  assert.ok(!topicsOf(a, () => a.edit(key, { title: 'Other' })).includes('questions'))
})

test('an archived ticket and its question have the chat of the sub-project', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  const question = ask(a, 'worker', key)
  a.archive(key)
  assert.deepEqual([ofTicket(a, key), ofQuestion(a, question)], ['web', 'web'])
})

test('a question of a dispatcher without a ticket belongs to its sub-project, also after a replacement', async (t) => {
  const a = await AreaApp.open(t)
  a.addDispatcher('Web')
  const question = ask(a, 'web-d')
  assert.equal(ofQuestion(a, question), 'web')
  a.addDispatcher('Web', 'web-d2')
  assert.equal(ofQuestion(a, question), 'web')
  assert.equal(getQuestion(a.app, HUMAN, question).thread?.id, 'web-d')
  a.delete('Web')
  assert.equal(ofQuestion(a, question), 'main')
})

test('a question of a former chat of a sub-project has the present one', async (t) => {
  const a = await AreaApp.open(t)
  const question = ask(a, 'web')
  a.register('Web', 'old')
  assert.equal(ofQuestion(a, question), 'old')
})

test('a question of a worker without a ticket has the main chat, else the worker', async (t) => {
  const a = await AreaApp.open(t)
  const question = ask(a, 'worker')
  assert.equal(ofQuestion(a, question), 'main')
  a.register(null, null)
  assert.equal(ofQuestion(a, question), 'worker')
})

test('a question of a standing task has the main chat', async (t) => {
  const a = await AreaApp.open(t)
  const task = createStanding(a.app, HUMAN, DEMO, { name: 'Watch', instructions: 'Look at it', check: { kind: 'script', script: 'true' } })
  const id = Number(task.key.replace(/\D/g, ''))
  const question = `Q-${askStandingQuestion(a.app, { id, project_id: DEMO }, input(null))}`
  assert.equal(getQuestion(a.app, HUMAN, question).thread, null)
  assert.equal(ofQuestion(a, question), 'main')
})

test('the archived orchestrator that asked is the last choice', async (t) => {
  const a = await AreaApp.open(t, [null])
  const question = ask(a, 'main')
  a.end('main')
  assert.equal(ofQuestion(a, question), 'main')
})

test('a chat without a known link stays the chosen one', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  a.claim(key)
  // The chats that must not replace it have a link.
  for (const id of ['web', 'main', 'worker']) {
    a.app.db.run(
      `INSERT INTO threads (thread_id, link, seen_at) VALUES (:id, :link, '2027-01-01T00:00:00.000Z')
       ON CONFLICT (thread_id) DO UPDATE SET link = excluded.link`,
      { id, link: id === 'web' ? null : `https://app.example.com/threads/${id}` },
    )
  }
  assert.equal(a.ticket(key).thread?.link, 'https://app.example.com/threads/worker')
  const chat = link(a, a.ticket(key))
  assert.deepEqual([chat?.id, chat?.link], ['web', null])
})

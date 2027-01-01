import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { listNotifications, notifyStandingFailed } from '../src/server/notifications.ts'
import { projectById } from '../src/server/projects.ts'
import { createPush } from '../src/server/push.ts'
import { askQuestion, getQuestion } from '../src/server/questions.ts'
import { createStanding } from '../src/server/standing.ts'
import { editSubProject } from '../src/server/sub-projects.ts'
import type { EditSubProjectBody, Topic } from '../src/shared/types.ts'
import { agentIn, AreaApp, type Part } from './area-app.ts'
import { DEMO } from './harness.ts'
import { Device } from './push-device.ts'
import { until } from './schedule-app.ts'

/** A question, its notification and its push name the sub-project that it comes from. */

const ask = (a: AreaApp, thread: string, ticketKey: string | null = null) =>
  askQuestion(a.app, agentIn(thread), projectById(a.app, DEMO), {
    question: 'Which color?',
    options: ['Red', 'Blue'],
    context: '',
    recommended: null,
    ticketKey,
    blocking: false,
    mediaIds: [],
  }).key

const edit = (a: AreaApp, part: Part, changes: EditSubProjectBody) => editSubProject(a.app, HUMAN, a.area(part), changes)
const nameOfQuestion = (a: AreaApp, key: string) => getQuestion(a.app, HUMAN, key).subProject?.name ?? null
const noticeOf = (a: AreaApp, key: string) =>
  listNotifications(a.app).find(({ questionKey, ticketKey }) => (questionKey ?? ticketKey) === key)!

/** A phone that is subscribed. The result sends all pushes that wait and gives their titles in order. */
function phoneOf(a: AreaApp): () => Promise<string[]> {
  const device = new Device('https://web.push.apple.com/phone')
  const pushes: { title: string; tag: string }[] = []
  const push = createPush(a.app, async (_endpoint, _headers, body) => {
    pushes.push(device.read(body).notification)
    return { status: 201, reason: null, retryAfter: null }
  }, async () => false)
  push.subscribe(HUMAN, 'http://127.0.0.1:4999', device.body())
  return async () => {
    push.pump()
    await until('the pushes', () => !a.app.db.get("SELECT 1 FROM push_jobs WHERE state = 'pending'"))
    return pushes
      .splice(0)
      .sort((x, y) => Number(x.tag.slice(1)) - Number(y.tag.slice(1)))
      .map(({ title }) => title)
  }
}

function topicsOf(a: AreaApp, change: () => void): Topic[] {
  const { onChange } = a.app.db
  const topics: Topic[] = []
  a.app.db.onChange = (event) => {
    topics.push(...event.topics)
    onChange(event)
  }
  change()
  a.app.db.onChange = onChange
  return topics.filter((topic) => topic === 'questions' || topic === 'notifications').sort()
}

const BOTH = ['notifications', 'questions']

async function open(t: TestContext): Promise<AreaApp> {
  const a = await AreaApp.open(t)
  a.addDispatcher('Web')
  return a
}

test('the question, its notification and its push have the same sub-project', async (t) => {
  const a = await open(t)
  const send = phoneOf(a)
  const ticket = a.create('Web')
  const child = a.create(null, { parentKey: ticket })
  const keys = [ask(a, 'worker', ticket), ask(a, 'worker', child), ask(a, 'web-d'), ask(a, 'main')]
  const names = ['Web', 'Web', 'Web', null]
  assert.deepEqual(keys.map((key) => nameOfQuestion(a, key)), names)
  assert.deepEqual(keys.map((key) => noticeOf(a, key).subProject?.name ?? null), names)
  assert.deepEqual(noticeOf(a, keys[0]!).subProject, { id: a.id('Web'), name: 'Web' })
  assert.deepEqual(await send(), [...keys.slice(0, 3).map((key) => `${key} Demo / Web`), `${keys[3]} Demo`])
})

test('the notification of a review has the sub-project of the ticket, and one of a standing task has none', async (t) => {
  const a = await open(t)
  const ticket = a.create('Web')
  a.claim(ticket)
  a.move(ticket, 'review', agentIn('worker'))
  assert.equal(noticeOf(a, ticket).subProject?.name, 'Web')
  const check = { kind: 'script', script: 'true' } as const
  createStanding(a.app, HUMAN, DEMO, { name: 'Watch', instructions: 'Look at it', check })
  notifyStandingFailed(a.app, { id: 1, project_id: DEMO, name: 'Watch' }, 1, 3, 'Paused')
  assert.equal(listNotifications(a.app).find(({ standingKey }) => standingKey === 'S-1')!.subProject, null)
})

test('the title of a push keeps both names visible, and it has the name at the time of the send', async (t) => {
  const a = await open(t)
  const send = phoneOf(a)
  const [part, main] = [ask(a, 'web'), ask(a, 'main')]
  a.app.db.run('UPDATE projects SET title = ? WHERE id = ?', 'P'.repeat(50), DEMO)
  edit(a, 'Web', { name: 'S'.repeat(50) })
  assert.deepEqual(await send(), [
    `${part} ${'P'.repeat(19)}… / ${'S'.repeat(29)}…`,
    `${main} ${'P'.repeat(39)}…`,
  ])
})

test('a new name, a move and a delete report the questions and the notifications', async (t) => {
  const a = await open(t)
  const ticket = a.create('Web')
  assert.deepEqual(topicsOf(a, () => edit(a, 'Web', { responsibility: 'Something else' })), [])
  assert.deepEqual(topicsOf(a, () => edit(a, 'Web', { name: 'Site' })), BOTH)
  edit(a, 'Site' as Part, { name: 'Web' })
  assert.deepEqual(topicsOf(a, () => a.give(ticket, 'Api')), BOTH)
  const question = ask(a, 'web-d')
  a.register('Web', null)
  assert.deepEqual(topicsOf(a, () => a.delete('Web')), BOTH)
  assert.deepEqual([nameOfQuestion(a, question), noticeOf(a, question).subProject], [null, null])
})

test('a thread that becomes the chat or the dispatcher of a sub-project gives its questions the name', async (t) => {
  const a = await open(t)
  const question = ask(a, 'old')
  const names = () => [nameOfQuestion(a, question), noticeOf(a, question).subProject?.name ?? null]
  assert.deepEqual(names(), [null, null])
  assert.deepEqual(topicsOf(a, () => a.register('Web', 'old')), BOTH)
  assert.deepEqual(names(), ['Web', 'Web'])
  assert.deepEqual(topicsOf(a, () => a.register('Web', 'old')), [])

  const other = ask(a, 'api-d')
  assert.equal(nameOfQuestion(a, other), null)
  assert.deepEqual(topicsOf(a, () => a.addDispatcher('Api')), BOTH)
  assert.deepEqual([nameOfQuestion(a, other), noticeOf(a, other).subProject?.name], ['Api', 'Api'])
})

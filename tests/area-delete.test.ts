import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { removeDispatcher, renewOrHandOver, sendNote } from '../src/server/dispatcher.ts'
import { orchestratorInfo, startOrchestrator } from '../src/server/orchestrator.ts'
import { projectById } from '../src/server/projects.ts'
import { deleteSubProject } from '../src/server/sub-projects.ts'
import { agentIn, AreaApp } from './area-app.ts'
import { DEMO } from './harness.ts'

/** The user deletes a sub-project. Its tickets stay, and the main orchestrator gets what is still open. */

async function open(t: TestContext): Promise<AreaApp> {
  const a = await AreaApp.open(t)
  a.t3.behave({ turn: { status: 'completed' } })
  return a
}

test('the tickets keep everything, and main hears once of the free ones in Todo', async (t) => {
  const a = await open(t)
  const [free, child, claimed, backlog, archived] = [
    a.create('Web'),
    a.create('Web', { parentKey: 'DEMO-1' }),
    a.create('Web'),
    a.create('Web', { status: 'backlog' }),
    a.create('Web'),
  ]
  a.comment(backlog, 'Hello')
  await a.deliver()
  a.claim(claimed)
  a.archive(archived)
  const before = a.got.web!
  const kept = (key: string) => {
    const { status, thread, archivedAt, comments, parent } = a.ticket(key)
    return [status, thread?.id, archivedAt, comments.map(({ body }) => body), parent?.key]
  }
  const keys = [free, child, claimed, backlog, archived]
  const states = keys.map(kept)
  a.delete('Web')
  a.pass()
  await a.deliver()
  assert.deepEqual(keys.map(kept), states)
  assert.ok(keys.every((key) => a.ticket(key).subProject === null))
  assert.deepEqual(a.got, { web: before, main: [`+${free} +${child}`] })
  a.restore(archived)
  a.pass()
  await a.deliver()
  assert.deepEqual(a.got, { web: before, main: [`+${free} +${child}`, `+${archived}`] })
})

test('the name is free again, also while a message about the old one is uncertain', async (t) => {
  const a = await open(t)
  const old = a.id('Web')!
  const key = a.create('Web')
  await a.startSend(true)
  await a.finishSend(true)
  assert.equal(a.delivery(key)!.state, 'uncertain')
  const { id } = a.messages[0]!
  a.delete('Web')
  await a.deliver()
  assert.deepEqual(a.got, { main: [`+${key}`] })
  a.add('web')
  assert.notEqual(a.id('Web'), old)
  assert.equal(a.area('Web').chat, null)
  a.register('Web', 'old')
  a.create('Web')
  await a.deliver()
  a.retry(id)
  a.pass()
  await a.deliver()
  assert.deepEqual(a.got, { main: [`+${key}`], old: ['+DEMO-2'] })
  assert.throws(() => deleteSubProject(a.app, HUMAN, old), { code: 'not_found' })
})

test('what waits for the sub-project itself is cancelled, and the rest goes to main', async (t) => {
  const a = await open(t)
  a.addDispatcher('Web')
  const project = projectById(a.app, DEMO)
  a.wait('web-d')
  sendNote(a.app, agentIn('web'), project, 'A note')
  a.create('Web', { status: 'backlog' })
  a.comment('DEMO-1', 'Hello')
  a.answer('web')
  a.answer('web-d')
  await a.deliver()
  a.delete('Web')
  a.wait('web-d', false)
  a.pass()
  await a.deliver()
  const answer = (number: number) => `The user answered question Q-${number} on the kanban board.`
  assert.deepEqual(a.got, { main: [...a.textsOf('main')] })
  assert.deepEqual(a.textsOf('main').toSorted(), ['DEMO-1:Hello', answer(1), answer(2)])
  assert.deepEqual(a.messages.filter(({ news }) => news === 'notes'), [])
  await a.minutes(12)
  assert.equal(a.textsOf('main').length, 3)
})

test('the former dispatcher of a deleted sub-project can do nothing in the main part', async (t) => {
  const a = await open(t)
  a.addDispatcher('Web')
  const project = projectById(a.app, DEMO)
  renewOrHandOver(a.app, agentIn('web-d'), project)
  a.delete('Web')
  const error = { code: 'conflict', message: 'The sub-project Web was deleted.' }
  assert.throws(() => sendNote(a.app, agentIn('web-d'), project, 'Too late'), error)
  assert.throws(() => removeDispatcher(a.app, agentIn('web-d'), project), error)
  const info = orchestratorInfo(a.app, project, 'web-d')
  assert.deepEqual([info.subProject, info.orchestrator!.id], [null, 'main'])
  // The former chat is an ordinary thread, and it can become an orchestrator chat again.
  a.register('Api', 'web')
  assert.equal(a.area('Api').chat, 'web')
})

test('no delete while the board starts the chat, and an order that waits is dropped', async (t) => {
  const a = await open(t)
  a.t3.allowStart()
  a.register('Web', null)
  a.world.isOnline = false
  startOrchestrator(a.app, HUMAN, DEMO, a.id('Web'))
  a.app.db.run("UPDATE chat_starts SET state = 'starting'")
  assert.throws(() => a.delete('Web'), {
    code: 'conflict',
    message: 'The board is launching the orchestrator of this sub-project. Try again in a minute.',
  })
  a.app.db.run("UPDATE chat_starts SET state = 'requested'")
  a.create('Web')
  a.delete('Web')
  a.world.isOnline = true
  await a.run()
  assert.deepEqual([a.world.starts, a.got], [0, { main: ['+DEMO-1'] }])
})

test('a send that runs during the delete ends as always', async (t) => {
  const a = await open(t)
  a.create('Web', { status: 'backlog' })
  a.comment('DEMO-1', 'Hello')
  await a.startSend()
  a.delete('Web')
  await a.finishSend()
  a.pass()
  await a.deliver()
  assert.deepEqual(a.got, { web: ['DEMO-1:Hello'] })
})

test('only the user deletes one', async (t) => {
  const a = await open(t)
  assert.throws(() => deleteSubProject(a.app, agentIn('main'), a.id('Web')!), { code: 'forbidden' })
  assert.equal(a.area('Web').chat, 'web')
})

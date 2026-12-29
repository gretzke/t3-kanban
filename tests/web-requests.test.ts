import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blankAnswer, pruneAnswers, type Answers } from '../web/answers.ts'
import { Failure } from '../web/api.ts'
import { resourceRequests } from '../web/requests.ts'

test('a later board refresh cannot hide a ticket deletion or erase its error', async () => {
  const board = { value: 'old' }
  const ticket = { value: 'open' }
  let error = ''
  const requests = resourceRequests((text) => (error = text))
  const detail = Promise.withResolvers<string>()
  const pending = requests.load(detail.promise, ticket)
  await requests.load(Promise.resolve('new'), board)
  detail.reject(new Failure(404))
  await pending
  assert.equal(ticket.value, null)
  assert.equal(board.value, 'new')
  assert.match(error, /404/)
  await requests.load(Promise.resolve('newer'), board)
  assert.match(error, /404/)
  await requests.load(Promise.resolve('restored'), ticket)
  assert.equal(error, '')
})

test('resources recover independently and ignore stale data and failures', async () => {
  const board = { value: 'old' }
  const ticket = { value: 'open' }
  let error = ''
  const requests = resourceRequests((text) => (error = text))
  const stale = Promise.withResolvers<string>()
  const pending = requests.load(stale.promise, board)
  await requests.load(Promise.reject(new Failure(502)), board)
  await requests.load(Promise.reject(new Failure(503)), ticket)
  stale.resolve('outdated')
  await pending
  assert.match(error, /502/)
  assert.match(error, /503/)
  assert.equal(board.value, 'old')
  assert.equal(ticket.value, 'open')
  await requests.load(Promise.resolve('new ticket'), ticket)
  assert.match(error, /502/)
  assert.doesNotMatch(error, /503/)
  const old = requests.load(Promise.reject(new Failure(404)), board)
  await requests.load(Promise.resolve('new'), board)
  await old
  assert.equal(board.value, 'new')
  assert.equal(error, '')
})

test('navigation clears the old page errors and invalidates outstanding loads', async () => {
  const ticket = { value: 'open' }
  let error = ''
  const requests = resourceRequests((text) => (error = text))
  await requests.load(Promise.reject(new Failure(502)), ticket)
  const pending = requests.load(Promise.reject(new Failure(404)), ticket)
  requests.clear()
  await pending
  assert.equal(error, '')
  assert.equal(ticket.value, 'open')
})

test('only an accepted server list prunes drafts, never a cached edit or superseded response', async () => {
  const requests = resourceRequests(() => {})
  const cache = { value: [{ key: 'old', status: 'open' as 'open' | 'answered' }] }
  let drafts: Answers = new Map([['new', { ...blankAnswer, text: 'Keep this' }]])
  const prune = (list: typeof cache.value) => {
    drafts = pruneAnswers(drafts, list)
  }
  const late = Promise.withResolvers<typeof cache.value>()
  const pending = requests.load(late.promise, cache, prune)
  cache.value = [{ key: 'old', status: 'answered' }]
  await requests.load(Promise.resolve([...cache.value, { key: 'new', status: 'open' as const }]), cache, prune)
  late.resolve([])
  await pending
  assert.equal(drafts.get('new')?.text, 'Keep this')
  await requests.load(Promise.resolve([]), cache, prune)
  assert.equal(drafts.size, 0)
})

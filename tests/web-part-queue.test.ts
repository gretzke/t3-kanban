import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextPart, restoreQueue, updateQueue, type PartQueue } from '../web/part-queue.ts'

function add(queue: PartQueue, clientId: string, text: string) {
  return updateQueue(updateQueue(queue, { type: 'write', text }), { type: 'enqueue', clientId })
}

const first = add(restoreQueue(null), 'a', 'First')
const three = add(add(first, 'b', 'Second'), 'c', 'Third')

test('Enter consumes the field once, including a duplicate submit before the next render', () => {
  assert.equal(first.text, '')
  assert.equal(updateQueue(first, { type: 'enqueue', clientId: 'again' }), first)
  assert.equal(add(first, 'blank', '   ').rows.length, 1)
  assert.deepEqual(
    three.rows.map((row) => row.title),
    ['First', 'Second', 'Third'],
  )
})

test('only the head can finish and a failed row blocks later titles until retry with the same client ID', () => {
  const typing = updateQueue(three, { type: 'write', text: 'Fourth' })
  assert.equal(nextPart(typing)?.clientId, 'a')
  assert.equal(updateQueue(typing, { type: 'sent', clientId: 'b' }), typing)
  const second = updateQueue(typing, { type: 'sent', clientId: 'a' })
  const failed = updateQueue(second, { type: 'failed', clientId: 'b', error: 'Offline' })
  assert.equal(nextPart(failed), undefined)
  assert.deepEqual(failed.rows[0], { clientId: 'b', title: 'Second', state: 'failed', error: 'Offline' })
  const retry = updateQueue(failed, { type: 'retry', clientId: 'b' })
  assert.equal(nextPart(retry)?.clientId, 'b')
  const third = updateQueue(retry, { type: 'sent', clientId: 'b' })
  assert.equal(nextPart(third)?.title, 'Third')
  assert.equal(third.text, 'Fourth')
})

test('removing a failure resumes waiting rows and stale responses cannot remove the next row', () => {
  const failed = updateQueue(three, { type: 'failed', clientId: 'a', error: 'Offline' })
  const next = updateQueue(failed, { type: 'remove', clientId: 'a' })
  assert.equal(nextPart(next)?.clientId, 'b')
  assert.equal(updateQueue(next, { type: 'sent', clientId: 'a' }), next)
})

test('reloading waits for explicit retry of each unsent row, preserving failures and unfinished text', () => {
  const failed = updateQueue(three, { type: 'failed', clientId: 'a', error: 'Offline' })
  const restored = restoreQueue(JSON.stringify({ ...failed, text: 'Fourth' }))
  assert.equal(restored.text, 'Fourth')
  assert.equal(restored.rows[0].error, 'Offline')
  assert.equal(nextPart(restored), undefined)
  const paused = updateQueue(restored, { type: 'remove', clientId: 'a' })
  assert.equal(nextPart(paused), undefined)
  assert.equal(updateQueue(paused, { type: 'retry', clientId: 'c' }), paused)
  const resumed = updateQueue(paused, { type: 'retry', clientId: 'b' })
  assert.equal(nextPart(resumed)?.clientId, 'b')
  assert.equal(nextPart(updateQueue(resumed, { type: 'sent', clientId: 'b' })), undefined)
  assert.equal(nextPart(restoreQueue(JSON.stringify(resumed))), undefined)
  assert.deepEqual(restoreQueue('invalid'), { text: '', rows: [] })
})

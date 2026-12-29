import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadQueue, nextPart, restoreQueue, saveAction, syncQueue, updateQueue, type PartQueue, type Store } from '../web/part-queue.ts'

function add(queue: PartQueue, clientId: string, text: string) {
  return updateQueue(updateQueue(queue, { type: 'write', text }), { type: 'enqueue', clientId })
}

const first = add(restoreQueue([]), 'a', 'First')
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

test('a failed row blocks later titles until retry with the same client ID', () => {
  const typing = updateQueue(three, { type: 'write', text: 'Fourth' })
  assert.equal(nextPart(typing)?.clientId, 'a')
  assert.deepEqual(updateQueue(typing, { type: 'sent', clientId: 'b' }).rows, [three.rows[0], three.rows[2]])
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
  const stored = failed.rows.map((row, at) => ({ ...row, at }))
  const restored = restoreQueue(stored, { text: 'Fourth', rows: [] })
  assert.equal(restored.text, 'Fourth')
  assert.equal(restored.rows[0].error, 'Offline')
  assert.equal(nextPart(restored), undefined)
  const paused = updateQueue(restored, { type: 'remove', clientId: 'a' })
  assert.equal(nextPart(paused), undefined)
  assert.equal(updateQueue(paused, { type: 'retry', clientId: 'c' }), paused)
  const resumed = updateQueue(paused, { type: 'retry', clientId: 'b' })
  assert.equal(nextPart(resumed)?.clientId, 'b')
  assert.equal(nextPart(updateQueue(resumed, { type: 'sent', clientId: 'b' })), undefined)
  assert.equal(nextPart(restoreQueue(stored.slice(1))), undefined)
  assert.deepEqual(restoreQueue(stored.slice(1), resumed), resumed)
})

function fakeStore(): Store {
  const entries = new Map<string, string>()
  return {
    get length() {
      return entries.size
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => void entries.set(name, value),
    removeItem: (name) => void entries.delete(name),
  }
}

/** A page of the parent DEMO-1. The tabs of one browser share the first store. */
function openTab(shared: Store, key = 'DEMO-1') {
  const stores = { shared, tab: fakeStore() }
  let queue = loadQueue(stores, key)
  const act = (action: Parameters<typeof saveAction>[3]) => void (queue = saveAction(stores, key, queue, action))
  return {
    write: (text: string) => act({ type: 'write', text }),
    enqueue(clientId: string, text: string) {
      act({ type: 'write', text })
      act({ type: 'enqueue', clientId })
    },
    fail: (clientId: string) => act({ type: 'failed', clientId, error: 'Offline' }),
    act: (type: 'sent' | 'retry' | 'remove', clientId: string) => act({ type, clientId }),
    sync: () => void (queue = syncQueue(stores, key, queue)),
    reload: () => void (queue = loadQueue(stores, key)),
    next: () => nextPart(queue)?.clientId,
    text: () => queue.text,
    rows: () => queue.rows.map((row) => row.title + ' ' + row.state),
  }
}

test('titles queued offline in two tabs are all there once and in order after a reload of both', () => {
  const shared = fakeStore()
  const [one, two] = [openTab(shared), openTab(shared)]
  one.enqueue('z', 'First')
  one.fail('z')
  two.enqueue('b', 'Second')
  one.enqueue('a', 'Third')
  two.enqueue('c', 'Fourth')
  for (const tab of [one, two]) {
    tab.reload()
    assert.deepEqual(tab.rows(), ['First failed', 'Second paused', 'Third paused', 'Fourth paused'])
    assert.equal(tab.next(), undefined)
  }
})

test('a removed title does not come back when the other tab fails or sends it', () => {
  for (const finish of ['fail', 'sent'] as const) {
    const shared = fakeStore()
    const [sender, other] = [openTab(shared), openTab(shared)]
    sender.enqueue('a', 'Removed')
    sender.enqueue('b', 'Next')
    other.sync()
    other.act('remove', 'a')
    if (finish === 'fail') sender.fail('a')
    else sender.act('sent', 'a')
    assert.deepEqual(sender.rows(), ['Next waiting'])
    assert.equal(sender.next(), 'b')
    other.sync()
    assert.deepEqual(other.rows(), ['Next paused'])
  }
})

test('a retry of the failed head in another tab lets the waiting titles go on', () => {
  const shared = fakeStore()
  const [one, two] = [openTab(shared), openTab(shared)]
  one.enqueue('a', 'Head')
  one.enqueue('b', 'Waits')
  one.fail('a')
  two.sync()
  assert.deepEqual(two.rows(), ['Head failed', 'Waits paused'])
  two.act('retry', 'a')
  one.sync()
  assert.deepEqual(one.rows(), ['Head paused', 'Waits waiting'])
  assert.equal(one.next(), undefined)
  two.act('sent', 'a')
  assert.equal(two.next(), undefined)
  one.sync()
  assert.equal(one.next(), 'b')
})

test('a tab finishes its title behind one that it took over', () => {
  const shared = fakeStore()
  const tab = openTab(shared)
  tab.enqueue('b', 'Own')
  shared.setItem('parts:DEMO-1:a', JSON.stringify({ title: 'Taken over', at: 0 }))
  tab.fail('b')
  assert.deepEqual(tab.rows(), ['Taken over paused', 'Own failed'])
})

test('each tab keeps its unfinished text over a reload, and a new tab gets the last one', () => {
  const shared = fakeStore()
  const [one, two] = [openTab(shared), openTab(shared)]
  one.write('Text one')
  two.write('Text two')
  one.sync()
  assert.equal(one.text(), 'Text one')
  for (const tab of [one, two]) tab.reload()
  assert.deepEqual([one.text(), two.text(), openTab(shared).text()], ['Text one', 'Text two', 'Text two'])
  one.enqueue('a', 'Done')
  one.reload()
  two.reload()
  assert.deepEqual([one.text(), two.text(), openTab(shared).text()], ['', 'Text two', ''])
})

test('a tab keeps a text that it took over when another tab queues a title', () => {
  const shared = fakeStore()
  shared.setItem('parts:DEMO-1', JSON.stringify({ text: 'Older text', rows: [] }))
  const [one, two] = [openTab(shared), openTab(shared)]
  two.enqueue('a', 'Title')
  one.reload()
  assert.equal(one.text(), 'Older text')
})

test('the older format is taken over, also from a tab that writes it again', () => {
  const shared = fakeStore()
  const older = {
    text: 'Unfinished',
    rows: [
      { clientId: 'b', title: 'Offline', state: 'failed', error: 'Offline' },
      { clientId: 'a', title: 'Behind', state: 'waiting' },
      { clientId: 'broken' },
      null,
    ],
  }
  shared.setItem('parts:DEMO-1', JSON.stringify(older))
  const tab = openTab(shared)
  assert.equal(tab.text(), 'Unfinished')
  assert.deepEqual(tab.rows(), ['Offline failed', 'Behind paused'])
  assert.deepEqual(JSON.parse(shared.getItem('parts:DEMO-1')!), { text: 'Unfinished' })

  tab.enqueue('c', 'New')
  tab.act('retry', 'b')
  const rows = [...older.rows, { clientId: 'd', title: 'From the older page', state: 'waiting' }]
  shared.setItem('parts:DEMO-1', JSON.stringify({ text: '', rows }))
  tab.write('Mine')
  assert.deepEqual(tab.rows(), ['Offline waiting', 'Behind paused', 'From the older page paused', 'New waiting'])
  tab.act('sent', 'b')
  assert.deepEqual(openTab(shared).rows(), ['Behind paused', 'From the older page paused', 'New paused'])
})

test('broken entries and the entries of other parents are ignored', () => {
  const shared = fakeStore()
  openTab(shared, 'DEMO-12').enqueue('x', 'Other parent')
  shared.setItem('parts:DEMO-1', 'invalid')
  for (const [name, value] of Object.entries({ a: 'invalid', b: 'null', c: '{"title":1,"at":1}', d: '{"title":"No time"}' })) {
    shared.setItem('parts:DEMO-1:' + name, value)
  }
  const tab = openTab(shared)
  assert.deepEqual([tab.text(), tab.rows()], ['', []])
  tab.enqueue('e', 'Good')
  assert.deepEqual(openTab(shared).rows(), ['Good paused'])
  assert.deepEqual(openTab(shared, 'DEMO-12').rows(), ['Other parent paused'])
})

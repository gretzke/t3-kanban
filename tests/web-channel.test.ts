import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { liveChannel } from '../web/channel.ts'

class FakeEventSource extends EventTarget {
  readyState = 0
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  close() {
    this.readyState = 2
  }
  /** Waits for a load that does not hang. */
  async open() {
    this.readyState = 1
    this.onopen!()
    await new Promise((resolve) => setImmediate(resolve))
  }
  change(data: string) {
    this.dispatchEvent(new MessageEvent('change', { data }))
  }
}

function start(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sources: FakeEventSource[] = []
  const changes: string[] = []
  const page = { load: async () => {}, loads: 0, recoveries: 0 }
  const live = liveChannel({
    connect: () => {
      const source = new FakeEventSource()
      sources.push(source)
      return source as unknown as EventSource
    },
    load: async () => {
      page.loads++
      await page.load()
      live.loaded()
    },
    recovered: () => void page.recoveries++,
    changed: (data) => void changes.push(data),
  })
  live.resume()
  const last = () => sources.at(-1)!
  /** The next attempt starts after this wait, and not before. */
  function waits(ms: number) {
    const count = sources.length
    t.mock.timers.tick(ms - 1)
    assert.equal(sources.length, count, `an attempt before ${ms} ms`)
    t.mock.timers.tick(1)
    assert.equal(sources.length, count + 1, `no attempt after ${ms} ms`)
  }
  return { live, sources, changes, page, last, waits, pass: (ms: number) => t.mock.timers.tick(ms) }
}

test('the waits grow to 15 seconds', (t) => {
  const { live, page, last, waits } = start(t)
  for (const ms of [2000, 4000, 8000, 15_000, 15_000]) {
    last().onerror!()
    assert.equal(live.offline.value, true)
    assert.equal(last().readyState, 2)
    waits(ms)
  }
  assert.equal(page.loads, 0)
})

test('several losses start one timer and one connection', (t) => {
  const { live, sources, waits, pass } = start(t)
  live.lost()
  live.lost()
  live.lost()
  waits(2000)
  pass(20_000)
  assert.equal(sources.length, 2)
})

test('a resume connects at once and starts the waits again', (t) => {
  const { live, sources, last, waits, pass } = start(t)
  for (const ms of [2000, 4000]) {
    last().onerror!()
    waits(ms)
  }
  last().onerror!()
  live.resume()
  assert.equal(sources.length, 4)
  pass(20_000)
  assert.equal(sources.length, 4)
  last().onerror!()
  waits(2000)
})

test('a good load ends the recovery', async (t) => {
  const { live, sources, page, last, waits, pass } = start(t)
  last().onerror!()
  waits(2000)
  const { promise, resolve } = Promise.withResolvers<void>()
  page.load = () => promise
  await last().open()
  assert.equal(live.offline.value, true)
  assert.equal(live.connections.value, 1)
  assert.equal(page.recoveries, 0)
  resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(live.offline.value, false)
  assert.deepEqual([page.loads, page.recoveries], [1, 1])
  pass(600_000)
  assert.equal(sources.length, 2)
  last().onerror!()
  waits(2000)
})

test('the waits also grow if the connection opens but the data does not load', async (t) => {
  const { live, page, last, waits } = start(t)
  page.load = async () => live.lost()
  for (const ms of [2000, 4000, 8000, 15_000, 15_000]) {
    await last().open()
    assert.equal(live.offline.value, true)
    waits(ms)
  }
  assert.equal(page.recoveries, 0)
})

test('a connection that neither opens nor fails is replaced', (t) => {
  const { sources, waits, pass } = start(t)
  pass(29_999)
  assert.equal(sources[0]!.readyState, 0)
  pass(1)
  assert.equal(sources[0]!.readyState, 2)
  waits(2000)
})

test('events of an old connection do nothing', async (t) => {
  const { live, sources, changes, page, last, pass } = start(t)
  const old = last()
  live.resume()
  assert.equal(old.readyState, 2)
  await old.open()
  old.change('old')
  await last().open()
  old.onerror!()
  last().change('new')
  pass(600_000)
  assert.deepEqual(changes, ['new'])
  assert.deepEqual([sources.length, page.loads, page.recoveries, live.connections.value], [2, 1, 0, 1])
  assert.equal(live.offline.value, false)
})

test('a resume with an open connection does nothing', async (t) => {
  const { live, sources, page, last } = start(t)
  await last().open()
  live.resume()
  assert.deepEqual([sources.length, page.loads, last().readyState], [1, 1, 1])
})

test('a good load ends nothing while the connection is not open', (t) => {
  const { live, page, last, waits } = start(t)
  last().onerror!()
  waits(2000)
  live.loaded()
  assert.equal(live.offline.value, true)
  assert.equal(page.recoveries, 0)
  last().onerror!()
  live.loaded()
  waits(4000)
})

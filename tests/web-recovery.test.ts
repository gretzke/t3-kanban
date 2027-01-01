import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { effect } from '@preact/signals'
import { api } from '../web/api.ts'

const UNREACHABLE = "Can't reach the board"
/** A browser tries an interrupted EventSource again by itself, until the page closes it. */
const NATIVE_RETRY_MS = 3000

let pages = 0

const settle = async () => {
  for (let round = 0; round < 8; round++) await new Promise((resolve) => setImmediate(resolve))
}

/** The real state of the page at this address, in a fake browser with a fake server. */
async function openPage(t: TestContext, route: string, { isDown = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const server = {
    isDown,
    /** Each answer shows it, so that a test can tell new data from old. */
    version: 1,
    hasParts: false,
    /** A status, no answer, or an answer that never comes, by path. The path of the live connection is events. */
    faults: new Map<string, number | 'lost' | 'hang'>(),
    /** All data requests, without the query. */
    requests: [] as string[],
    held: [] as (() => void)[],
    /** Answers the requests that hang. */
    release() {
      server.faults.clear()
      for (const resolve of server.held) resolve()
    },
    /** Stops the server also for the open connections. */
    stop() {
      server.isDown = true
      for (const source of sources) if (source.readyState === 1) source.interrupt()
    },
  }

  class FakeEventSource extends EventTarget {
    readyState = 0
    onopen: (() => void) | null = null
    onerror: (() => void) | null = null
    constructor() {
      super()
      sources.push(this)
      this.attempt()
    }
    attempt() {
      setImmediate(() => {
        if (this.readyState === 2) return
        if (server.isDown) return this.interrupt()
        const fault = server.faults.get('events')
        if (fault === 'hang') return
        this.readyState = fault ? 2 : 1
        if (this.readyState === 1) this.onopen?.()
        else this.onerror?.()
      })
    }
    interrupt() {
      this.readyState = 0
      setTimeout(() => this.attempt(), NATIVE_RETRY_MS)
      this.onerror?.()
    }
    close() {
      this.readyState = 2
    }
  }
  const sources: FakeEventSource[] = []

  function answer(path: string): unknown {
    const title = 'Version ' + server.version
    const ticket = { key: 'DEMO-1', projectId: 'demo', status: 'todo', title }
    const question = { key: 'DEMO-Q1', status: 'open', question: title, media: [] }
    const subtickets = server.hasParts ? [{ ...ticket, key: 'DEMO-2' }] : []
    switch (path) {
      case 'state':
        return { projects: [], tickets: [ticket], standing: [], counts: { openQuestions: server.version } }
      case 'settings':
        return { theme: 't3', appearance: 't3', archiveDoneDays: server.version }
      case 'questions':
        return [question]
      case 'questions/DEMO-Q1':
        return question
      case 'archive':
        return [ticket]
      case 'tickets/DEMO-1':
        return { ...ticket, media: [], subtickets }
      default:
        return []
    }
  }

  async function fetch(url: string, { signal }: RequestInit) {
    const path = url.replace('/api/', '').split('?')[0]!
    server.requests.push(path)
    const fault = server.isDown ? 'lost' : (server.faults.get(path) ?? server.faults.get('*'))
    if (fault === 'lost') throw new TypeError('Failed to fetch')
    if (fault === 'hang')
      return new Promise<Response>((resolve, reject) => {
        server.held.push(() => resolve(Response.json(answer(path))))
        signal!.addEventListener('abort', () => reject(signal!.reason))
      })
    if (fault) return Response.json({ error: { code: 'internal', message: 'Trouble with ' + path } }, { status: fault })
    return Response.json(answer(path))
  }

  const location = { pathname: route, search: '' }
  const visit = (_state: unknown, _title: string, url: string) => {
    ;[location.pathname, location.search] = [url.split('?')[0]!, url.includes('?') ? '?' + url.split('?')[1] : '']
  }
  const images: { complete: boolean; naturalWidth: number; src: string }[] = []
  const document = Object.assign(new EventTarget(), { hidden: false, images })
  const timers = { setTimeout, clearTimeout, setInterval }
  const window = Object.assign(new EventTarget(), timers, { scrollTo: () => {} })
  const browser = {
    location,
    history: { state: null, pushState: visit, replaceState: visit },
    window,
    document,
    localStorage: { setItem: () => {} },
    fetch,
    EventSource: FakeEventSource,
  }
  for (const [name, value] of Object.entries(browser)) {
    const own = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    t.after(() => {
      if (own) Object.defineProperty(globalThis, name, own)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return controller.signal
  })

  const file = '../web/state.ts?page=' + ++pages
  const state = (await import(file)) as typeof import('../web/state.ts')
  state.connect()
  await settle()
  return {
    state,
    server,
    sources,
    images,
    open: () => sources.filter((source) => source.readyState === 1),
    online: () => window.dispatchEvent(new Event('online')),
    visible: () => document.dispatchEvent(new Event('visibilitychange')),
    async pass(seconds: number) {
      for (let second = 0; second < seconds; second++) {
        t.mock.timers.tick(1000)
        await settle()
      }
    },
  }
}

test('several requests without an answer give one short message', async (t) => {
  const { state } = await openPage(t, '/', { isDown: true })
  assert.equal(state.message.value, UNREACHABLE)
})

test('an error of the server shows next to the lost connection, each text once', async (t) => {
  const { state, server } = await openPage(t, '/')
  server.faults.set('*', 'lost').set('settings', 500)
  state.reconnect()
  await settle()
  assert.equal(state.message.value, UNREACHABLE + ' Trouble with settings')
})

test('the board comes back after the next wait, and then nothing asks again', async (t) => {
  const { state, server, pass } = await openPage(t, '/', { isDown: true })
  const version = () => state.board.value?.counts.openQuestions
  await pass(7)
  server.isDown = false
  server.version = 2
  await pass(6)
  assert.equal(version(), undefined, 'the third wait has 8 seconds')
  await pass(1)
  assert.equal(version(), 2)
  assert.equal(state.questions.value?.[0]?.question, 'Version 2')
  assert.equal(state.preferences.settings.value?.archiveDoneDays, 2)
  assert.equal(state.message.value, '')
  assert.equal(state.interrupted.value, false)
  const { length } = server.requests
  await pass(600)
  assert.equal(server.requests.length, length)
})

test('the message stays the same from attempt to attempt, also during a navigation', async (t) => {
  const { state, server, sources, pass } = await openPage(t, '/', { isDown: true })
  const texts: string[] = []
  t.after(effect(() => void texts.push(state.message.value || (state.interrupted.value ? 'Reconnecting…' : ''))))
  await pass(15)
  assert.equal(sources.length, 4)
  state.go('/q')
  await settle()
  await pass(30)
  assert.equal(sources.length, 9)
  assert.deepEqual(texts, [UNREACHABLE])
  server.isDown = false
  await pass(15)
  assert.deepEqual(texts, [UNREACHABLE, ''])
})

for (const event of ['online', 'visible'] as const)
  test(`the board loads at once when the page is ${event}`, async (t) => {
    const page = await openPage(t, '/', { isDown: true })
    await page.pass(20)
    page.server.isDown = false
    // The data must not wait for the live connection.
    page.server.faults.set('events', 'hang')
    page[event]()
    await settle()
    assert.equal(page.open().length, 0)
    assert.equal(page.state.board.value?.counts.openQuestions, 1)
    assert.equal(page.state.message.value, '')
  })

test('two signals in the same moment leave one connection', async (t) => {
  const { server, sources, open, online, visible, pass } = await openPage(t, '/', { isDown: true })
  await pass(20)
  server.isDown = false
  online()
  visible()
  await settle()
  await pass(60)
  assert.equal(open().length, 1)
  assert.deepEqual([...new Set(sources.slice(0, -1).map((source) => source.readyState))], [2])
})

test('no data request goes out during the waits', async (t) => {
  const { server, sources, pass } = await openPage(t, '/', { isDown: true })
  const { length } = server.requests
  await pass(60)
  assert.ok(sources.length > 5)
  assert.equal(server.requests.length, length)
})

test('an error of the server does not start the timer while the live connection is open', async (t) => {
  const { state, server, sources, pass } = await openPage(t, '/')
  server.faults.set('*', 500)
  state.reconnect()
  await settle()
  assert.match(state.message.value, /Trouble with state/)
  const { length } = server.requests
  await pass(600)
  assert.equal(server.requests.length, length)
  assert.equal(sources.length, 1)
  assert.equal(state.interrupted.value, false)
})

test('the board comes back after a proxy refused the live connection', async (t) => {
  const { state, server, pass } = await openPage(t, '/')
  server.faults.set('*', 502).set('events', 502)
  server.stop()
  server.isDown = false
  assert.equal(state.message.value, '')
  assert.equal(state.interrupted.value, true)
  await pass(3)
  assert.equal(state.interrupted.value, true)
  server.faults.clear()
  server.version = 2
  await pass(4)
  assert.equal(state.interrupted.value, false)
  assert.equal(state.board.value?.counts.openQuestions, 2)
})

test('good data ends the message while a proxy still refuses the live connection', async (t) => {
  const { state, server, pass } = await openPage(t, '/', { isDown: true })
  server.isDown = false
  server.faults.set('events', 502)
  await pass(3)
  assert.equal(state.message.value, UNREACHABLE)
  state.reconnect()
  await settle()
  assert.deepEqual([state.message.value, state.interrupted.value], ['', true])
  await pass(60)
  assert.deepEqual([state.message.value, state.interrupted.value], ['', true])
})

test('connections that drop before the data arrives keep one steady message', async (t) => {
  const { state, server, sources, open, pass } = await openPage(t, '/')
  server.stop()
  const shown: string[] = []
  t.after(effect(() => void shown.push(state.message.value || String(state.interrupted.value))))
  server.isDown = false
  server.faults.set('*', 'hang')
  const { length } = sources
  for (let second = 0; second < 50; second++) {
    await pass(1)
    for (const source of open()) source.interrupt()
  }
  assert.ok(sources.length >= length + 4)
  assert.ok(state.connections.value >= 5)
  assert.deepEqual(shown, ['true'])
})

test('only the load of the current page ends the recovery', async (t) => {
  const { state, server, open, pass } = await openPage(t, '/')
  server.stop()
  const shown: boolean[] = []
  t.after(effect(() => void shown.push(state.interrupted.value)))
  server.isDown = false
  server.faults.set('*', 'hang')
  await pass(2)
  assert.equal(open().length, 1)
  await pass(10)
  state.go('/q')
  await pass(25)
  assert.deepEqual(shown, [true], 'the load of the connection ended after its time limit')
  server.release()
  await settle()
  assert.deepEqual(shown, [true, false])
  assert.equal(state.message.value, '')
})

test('a good Retry ends the recovery completely while the load of the connection hangs', async (t) => {
  const { state, server, images, open, pass } = await openPage(t, '/')
  let reloads = 0
  images.push({ complete: true, naturalWidth: 0, get src() { return '/media/cover' }, set src(_) { reloads++ } })
  server.stop()
  await pass(13)
  server.isDown = false
  server.faults.set('*', 'hang')
  await pass(1)
  assert.equal(open().length, 1)
  assert.equal(reloads, 0)
  server.faults.clear()
  state.reconnect()
  await settle()
  assert.equal(state.interrupted.value, false)
  assert.equal(reloads, 1)
  server.stop()
  server.isDown = false
  await pass(1)
  assert.equal(state.interrupted.value, true)
  await pass(1)
  assert.equal(state.interrupted.value, false)
})

type State = Awaited<ReturnType<typeof openPage>>['state']

for (const [name, route, shown, hasParts] of [
  ['a ticket', '/t/DEMO-1', (s: State) => [s.ticket.value?.title], false],
  ['a ticket with sub-tickets', '/t/DEMO-1', (s: State) => [s.ticket.value?.title, s.questions.value?.[0]?.question], true],
  ['a question', '/q/DEMO-Q1', (s: State) => [s.question.value && 'question' in s.question.value && s.question.value.question], false],
  ['the archive', '/archive', (s: State) => [s.archived.value?.items[0]?.title], false],
] as const)
  test(`${name} has the new data after an outage`, async (t) => {
    const { state, server, pass } = await openPage(t, '/')
    server.hasParts = hasParts
    state.go(route)
    if (route === '/archive') void state.loadArchive()
    await settle()
    assert.ok(shown(state).every((text) => text === 'Version 1'))
    server.stop()
    await pass(3)
    assert.equal(state.interrupted.value, true)
    assert.ok(shown(state).every((text) => text === 'Version 1'))
    server.isDown = false
    server.version = 2
    await pass(4)
    assert.deepEqual([state.message.value, state.interrupted.value], ['', false])
    assert.ok(shown(state).every((text) => text === 'Version 2'))
  })

test('the recovery of a ticket waits for the questions of its sub-tickets', async (t) => {
  const { state, server, open, pass } = await openPage(t, '/')
  server.hasParts = true
  state.go('/t/DEMO-1')
  await settle()
  server.isDown = true
  state.reconnect()
  await settle()
  assert.equal(state.message.value, UNREACHABLE)
  server.isDown = false
  server.faults.set('questions', 'hang')
  await pass(2)
  assert.equal(open().length, 1)
  assert.equal(state.message.value, UNREACHABLE)
  server.faults.clear()
  state.reconnect()
  await settle()
  // A later good load does not wait for the one that hangs.
  assert.deepEqual([state.message.value, state.interrupted.value], ['', false])
})

test('a load that hangs ends, and the timer runs again', async (t) => {
  const { state, server, open, pass } = await openPage(t, '/', { isDown: true })
  server.isDown = false
  server.faults.set('state', 'hang')
  await pass(2)
  assert.equal(open().length, 1)
  assert.equal(state.message.value, UNREACHABLE)
  await pass(30)
  assert.equal(open().length, 0)
  assert.equal(state.message.value, UNREACHABLE)
  server.faults.clear()
  await pass(4)
  assert.equal(state.board.value?.counts.openQuestions, 1)
  assert.equal(state.message.value, '')
})

test('an action without an answer shows the message of the page until the board is back', async (t) => {
  const { state, server, pass } = await openPage(t, '/')
  server.isDown = true
  await state.move('DEMO-1', 'done')
  assert.deepEqual([state.message.value, state.problem.value], [UNREACHABLE, ''])
  await pass(3)
  assert.equal(state.message.value, UNREACHABLE)
  server.isDown = false
  await pass(4)
  assert.equal(state.message.value, '')
})

test('a form that is gone hands its lost request to the page', async (t) => {
  const { state, server, sources, pass } = await openPage(t, '/')
  const texts: string[] = []
  t.after(effect(() => void texts.push(state.message.value)))
  server.faults.set('state', 'lost')
  await state.act(() => api.state(), undefined, (error) => (state.problem.value = error.message))
  assert.deepEqual(texts, ['', UNREACHABLE])
  assert.equal(state.problem.value, '')
  server.faults.clear()
  await pass(2)
  assert.equal(state.message.value, '')
  assert.equal(sources.length, 2)
})

test('a form that shows a lost request itself changes nothing on the page', async (t) => {
  const { state, server, sources, pass } = await openPage(t, '/')
  server.faults.set('state', 'lost')
  await state.act(() => api.state(), undefined, () => {})
  await pass(10)
  assert.equal(state.message.value, '')
  assert.equal(sources.length, 1)
})

test('an action that the server refuses keeps its text', async (t) => {
  const { state, server, sources, pass } = await openPage(t, '/')
  server.faults.set('tickets/DEMO-1/move', 409)
  await state.move('DEMO-1', 'done')
  await pass(60)
  assert.equal(state.message.value, 'Trouble with tickets/DEMO-1/move')
  assert.equal(state.problem.value, state.message.value)
  assert.equal(sources.length, 1)
})

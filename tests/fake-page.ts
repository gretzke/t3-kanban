import type { TestContext } from 'node:test'
import { effect } from '@preact/signals'

/** A browser tries an interrupted EventSource again by itself, until the page closes it. */
const NATIVE_RETRY_MS = 3000

let pages = 0

export const settle = async () => {
  for (let round = 0; round < 8; round++) await new Promise((resolve) => setImmediate(resolve))
}

interface Options {
  isDown?: boolean
  standalone?: 'media' | 'navigator'
  navigation?: PerformanceNavigationTiming['type']
  last?: string
  blocked?: boolean
}

export function fakeBrowser(t: TestContext, route: string, options: Options = {}, extra = {}) {
  const storage = new Map<string, string>()
  if (options.last) storage.set('last-board', options.last)
  const confirmations: string[] = []
  const scrolls: number[][] = []
  const newWindow = () => Object.assign(new EventTarget(), {
    setTimeout, clearTimeout, setInterval, scrollTo: (...point: number[]) => scrolls.push(point),
  })
  const location = new URL(route, 'http://example.test')
  const entries = [{ state: null as unknown, url: location.href }]
  let index = 0
  function step(delta: number) {
    setImmediate(() => {
      const entry = entries[index + delta]
      if (!entry) return
      index += delta
      location.href = entry.url
      window.dispatchEvent(new Event('popstate'))
    })
  }
  const history = {
    get state() { return entries[index].state },
    get length() { return entries.length },
    replaceState(state: unknown, _title: string, url = location.href) {
      location.href = new URL(url, location).href
      entries[index] = { state, url: location.href }
    },
    pushState(state: unknown, title: string, url: string) {
      index++
      entries.length = index
      this.replaceState(state, title, url)
    },
    back: () => step(-1),
    forward: () => step(1),
  }
  const images: { complete: boolean; naturalWidth: number; src: string }[] = []
  const newDocument = () => Object.assign(new EventTarget(), { hidden: false, images })
  let navigation = options.navigation ?? 'navigate'
  const browser = {
    location, history,
    window: newWindow(),
    document: newDocument(),
    confirm: (question: string) => confirmations.push(question) > 0,
    matchMedia: (query: string) => ({ matches: query === '(display-mode: standalone)' && options.standalone === 'media' }),
    navigator: { standalone: options.standalone === 'navigator' },
    performance: { getEntriesByType: (type: string) => type === 'navigation' ? [{ type: navigation }] : [] },
    localStorage: {
      getItem(key: string) {
        if (options.blocked) throw new Error('Blocked')
        return storage.get(key) ?? null
      },
      setItem(key: string, value: string) {
        if (options.blocked) throw new Error('Blocked')
        storage.set(key, value)
      },
    },
    ...extra,
  }
  for (const [name, value] of Object.entries(browser)) {
    const own = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    t.after(() => {
      if (own) Object.defineProperty(globalThis, name, own)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  function reloadWindow() {
    navigation = 'reload'
    Object.assign(globalThis, { window: newWindow(), document: newDocument() })
  }
  return { storage, scrolls, confirmations, images, reloadWindow }
}

/** The real state of the page at this address, in a fake browser with a fake server. */
export async function openPage(t: TestContext, route: string, options: Options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const server = {
    isDown: options.isDown ?? false,
    projects: [
      { id: 'demo', prefix: 'DEMO', hidden: false, subProjects: [{ id: 3, name: 'Web app' }] },
      { id: 'other', prefix: 'OTHER', hidden: false, subProjects: [] },
      { id: 'hidden', prefix: 'HIDDEN', hidden: true, subProjects: [] },
    ],
    /** Each answer shows it, so that a test can tell new data from old. */
    version: 1,
    hasParts: false,
    deleted: false,
    /** A status, no answer, or an answer that never comes, by path. The path of the live connection is events. */
    faults: new Map<string, number | 'lost' | 'hang'>(),
    /** All data requests, without the query. */
    requests: [] as { method: string; path: string }[],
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
        return {
          projects: server.projects,
          tickets: server.deleted ? [] : [ticket],
          standing: [],
          counts: { openQuestions: server.version },
        }
      case 'settings':
        return {
          theme: 't3', appearance: 't3', tokenSaver: 'off', archiveDoneDays: server.version,
          tokenSaverAuto: { aheadOn: 10, aheadOff: 5, urgentLeft: 15 }, tokenSaverState: { isOn: false, accounts: [] },
        }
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

  async function fetch(url: string, { signal, method = 'GET' }: RequestInit) {
    const path = url.replace('/api/', '').split('?')[0]!
    server.requests.push({ method, path })
    function respond() {
      if (path === 'tickets/DEMO-1') {
        if (server.deleted)
          return Response.json({ error: { message: 'Ticket DEMO-1 does not exist' } }, { status: 404 })
        if (method === 'DELETE') {
          server.deleted = true
          return new Response(null, { status: 204 })
        }
      }
      return Response.json(answer(path))
    }
    const fault = server.isDown ? 'lost' : (server.faults.get(path) ?? server.faults.get('*'))
    if (fault === 'lost') throw new TypeError('Failed to fetch')
    if (fault === 'hang')
      return new Promise<Response>((resolve, reject) => {
        server.held.push(() => resolve(respond()))
        signal!.addEventListener('abort', () => reject(signal!.reason))
      })
    if (fault) return Response.json({ error: { code: 'internal', message: 'Trouble with ' + path } }, { status: fault })
    return respond()
  }

  const browser = fakeBrowser(t, route, options, { fetch, EventSource: FakeEventSource })
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return controller.signal
  })

  const paths: string[] = []
  async function load() {
    const file = '../web/state.ts?page=' + ++pages
    const state = (await import(file)) as typeof import('../web/state.ts')
    t.after(effect(() => void paths.push(state.path.value)))
    state.connect()
    await settle()
    return state
  }
  return {
    ...browser,
    paths,
    state: await load(),
    async reload() {
      for (const source of sources) source.close()
      browser.reloadWindow()
      return load()
    },
    opened: () => server.requests.map((request) => request.path).filter((p) => p.endsWith('/opened')),
    server,
    sources,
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

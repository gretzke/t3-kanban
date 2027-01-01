import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { LIMITS, type PushState } from '../src/shared/types.ts'
import { endedPushes, isStaleSubscription } from '../web/logic.ts'

const ORIGIN = 'https://my-mac.example.ts.net:8443'

test('a subscription goes only if the server does not know it or has another key', () => {
  const state = (publicKey: string | null, ...hashes: string[]): PushState => ({
    available: publicKey !== null,
    publicKey,
    subscriptions: hashes.map((endpointHash) => ({
      endpointHash,
      label: 'iPhone',
      createdAt: '',
      lastSuccessAt: null,
      lastError: null,
    })),
  })
  const cases: [string, PushState, string | null, boolean][] = [
    ['listed, same key', state('key', 'other', 'own'), 'key', false],
    ['listed, another key', state('key', 'own'), 'old', true],
    ['listed, the browser does not tell the key', state('key', 'own'), null, false],
    ['listed, the server has no key', state(null, 'own'), 'key', false],
    ['listed, the server cannot use its key', { ...state('key', 'own'), available: false }, 'old', false],
    ['not listed, same key', state('key', 'other'), 'key', true],
    ['not listed, no key is known', state(null), null, true],
  ]
  for (const [name, server, key, expected] of cases) {
    assert.equal(isStaleSubscription(server, 'own', key), expected, name)
  }
})

test('the app closes the pushes of notifications that ended or are read', () => {
  const shown = (...tags: string[]) => tags.map((tag) => ({ tag }))
  const list = (...ids: number[]) => ids.map((id) => ({ id, readAt: id % 2 === 0 ? '2030-01-01' : null }))
  const tagsOf = (tags: string[], ...ids: number[]) => endedPushes(shown(...tags), list(...ids)).map(({ tag }) => tag)
  assert.deepEqual(tagsOf(['n9', 'n8', 'n7', 'n6', 'n1'], 9, 8, 7), ['n8', 'n6', 'n1'])
  assert.deepEqual(tagsOf(['n1']), ['n1'])
  assert.deepEqual(tagsOf([], 1), [])
  // A push with a broken message has no tag.
  assert.deepEqual(tagsOf(['', 'n', 'nine', 'n1x', 'question-1'], 9), [])

  // A full list tells nothing about the notifications before its last one.
  const full = Array.from({ length: LIMITS.notifications }, (_, index) => 2 * (LIMITS.notifications - index) + 101)
  const oldest = full.at(-1)!
  const tags = [oldest + 1, oldest, oldest - 1, 1].map((id) => `n${id}`)
  assert.deepEqual(tagsOf(tags, ...full), [`n${oldest + 1}`])
  assert.deepEqual(tagsOf(tags, ...full.slice(1)), [`n${oldest + 1}`, `n${oldest - 1}`, 'n1'])
})

/** Safari before version 17. */
class OldURL extends URL {}
Object.defineProperty(OldURL, 'canParse', { value: undefined })

type Work = Promise<unknown>
type Shown = { tag: string; close: () => void }

async function assertPending(work: Work) {
  const settled = await Promise.race([work.then(() => true), setImmediate(false)])
  assert.equal(settled, false, 'The push ended before the clean-up or its time limit')
}

/** Runs the service worker with the given open pages and records what it does. */
function startWorker(...pages: string[]) {
  const done: unknown[][] = []
  const shown = new Set<string>()
  const requests: unknown[] = []
  const timers: { fire: () => void; ms: number }[] = []
  const registration = {
    showNotification: async (title: string, options: { body?: string; tag?: string; data: { navigate?: string } }) => {
      done.push(['show', title, options.body, options.tag, options.data.navigate])
      if (options.tag) shown.add(options.tag)
    },
    getNotifications: async (): Promise<Shown[]> => [...shown].map((tag) => ({
      tag,
      close: () => {
        done.push(['close', tag])
        shown.delete(tag)
      },
    })),
  }
  const listeners = new Map<string, (event: object) => void>()
  const windows = pages.map((url) => ({
    url,
    postMessage: (message: { navigate: string }) => done.push(['message', url, message.navigate]),
    focus: async () => done.push(['focus', url]),
  }))
  const self = {
    location: { origin: ORIGIN },
    fetch: async (url: unknown) => {
      requests.push(url)
      throw new Error('No network')
    },
    addEventListener: (type: string, listener: (event: object) => void) => listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow: async (url: string) => done.push(['open', url]) },
    registration,
  }
  const navigator = {
    setAppBadge: async (count: number) => {
      done.push(['badge', count])
      throw new Error('No badge')
    },
  }
  runInNewContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), {
    self,
    navigator,
    URL: OldURL,
    setTimeout: (fire: () => void, ms: number) => timers.push({ fire, ms }),
    fetch: self.fetch,
  })
  const fire = async (type: string, event: object) => {
    let work: Work | undefined
    listeners.get(type)!({ ...event, waitUntil: (promise: Work) => (work = promise) })
    assert.ok(work)
    await work
    assert.deepEqual(requests, [])
    return done
  }
  return {
    shown,
    registration,
    timers,
    click: (navigate?: string) =>
      fire('notificationclick', { notification: { data: { navigate }, close: () => done.push(['close']) } }),
    push: (text: string) => fire('push', { data: { json: () => JSON.parse(text) } }),
    declarative: (notification: object) => fire('push', { data: null, notification }),
  }
}

test('a click shows the page in the open app', async () => {
  const page = `${ORIGIN}/new`
  assert.deepEqual(await startWorker(`${ORIGIN}/media/abc`, page).click(`${ORIGIN}/q/Q-1`), [
    ['close'],
    ['message', page, '/q/Q-1'],
    ['focus', page],
  ])
})

test('a standing task notification opens its own page, even with a ticket of the same key', async () => {
  const page = ORIGIN + '/t/S-3'
  const target = ORIGIN + '/s/S-3'
  assert.deepEqual(await startWorker(page).click(target), [['close'], ['message', page, '/s/S-3'], ['focus', page]])
  assert.deepEqual(await startWorker().click(target), [['close'], ['open', target]])
})

test('a click opens a window if the app is not open', async () => {
  const opened = [['close'], ['open', `${ORIGIN}/q/Q-1`]]
  assert.deepEqual(await startWorker().click(`${ORIGIN}/q/Q-1`), opened)
  assert.deepEqual(await startWorker(`${ORIGIN}/media/abc`).click(`${ORIGIN}/q/Q-1`), opened)
})

test('a click never opens another origin', async () => {
  for (const address of ['https://evil.example/q/Q-1', 'javascript:alert(1)', 'not a url', undefined]) {
    assert.deepEqual(await startWorker().click(address), [['close'], ['open', `${ORIGIN}/`]], address)
    const page = `${ORIGIN}/n`
    assert.deepEqual(
      await startWorker(page).click(address),
      [['close'], ['message', page, '/'], ['focus', page]],
      address,
    )
  }
})

test('each push shows a notification, also with a broken message', async () => {
  const notification = { title: 'Q-1 Demo', body: 'Which colour?', navigate: `${ORIGIN}/q/Q-1`, tag: 'n1' }
  assert.deepEqual(await startWorker().push(JSON.stringify({ web_push: 8030, notification, app_badge: '3' })), [
    ['show', 'Q-1 Demo', 'Which colour?', 'n1', `${ORIGIN}/q/Q-1`],
    ['badge', 3],
  ])
  for (const text of ['{', 'null', '{}']) {
    const [shown] = await startWorker().push(text)
    assert.deepEqual(shown, ['show', 'T3 Kanban', undefined, undefined, undefined], text)
  }
})

for (const kind of ['normal', 'declarative']) {
  const push = (worker: ReturnType<typeof startWorker>, data: unknown, tag = 'n5') => {
    const notification = { title: 'Demo', body: 'Which colour?', tag, navigate: ORIGIN, data }
    return kind === 'declarative'
      ? worker.declarative(notification)
      : worker.push(JSON.stringify({ notification, app_badge: '2' }))
  }
  const display = kind === 'declarative' ? [] : [['show', 'Demo', 'Which colour?', 'n5', ORIGIN], ['badge', 2]]
  const ids = { unread: [5, 3], from: 0, to: 6 }

  test(`a ${kind} push closes only the ended notifications that it covers`, async () => {
    const worker = startWorker()
    const other = ['', 'n', 'n1x', 'question-1', '1']
    for (const tag of ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', ...other]) worker.shown.add(tag)
    assert.deepEqual(await push(worker, ids), [
      ...display,
      ['close', 'n1'], ['close', 'n2'], ['close', 'n4'], ['close', 'n6'],
    ])
    assert.deepEqual([...worker.shown], ['n3', 'n5', 'n7', ...other])
  })

  test(`a late ${kind} push leaves a newer push on the device`, async () => {
    const worker = startWorker()
    await push(worker, { unread: [8], from: 0, to: 8 }, 'n8')
    if (kind === 'declarative') worker.shown.add('n8')
    await push(worker, { unread: [5], from: 0, to: 5 })
    assert.ok(worker.shown.has('n8'))
  })

  test(`a ${kind} push leaves ids below the list and never closes itself`, async () => {
    const worker = startWorker()
    for (const tag of ['n19', 'n21', 'n22']) worker.shown.add(tag)
    await push(worker, { unread: [20], from: 20, to: 22 }, 'n22')
    assert.deepEqual([...worker.shown], ['n19', 'n22'])
  })

  test(`a ${kind} push with missing or broken data closes nothing`, async () => {
    for (const data of [undefined, null, {}, { unread: null, from: 0, to: 9 }, 'broken']) {
      const worker = startWorker()
      worker.shown.add('n1')
      assert.deepEqual(await push(worker, data), display)
    }
  })

  test(`errors when listing or closing notifications do not stop a ${kind} push`, async () => {
    const fail = (): never => {
      throw new Error('Not available')
    }
    for (const list of [undefined, fail, async () => fail(), async () => [{ tag: 'n1', close: fail }]]) {
      const worker = startWorker()
      if (list) worker.registration.getNotifications = list
      else Reflect.deleteProperty(worker.registration, 'getNotifications')
      assert.deepEqual(await push(worker, ids), display)
    }
  })

  test(`a ${kind} push waits at most a second for the shown notifications`, async () => {
    const worker = startWorker()
    worker.registration.getNotifications = () => new Promise(() => {})
    const work = push(worker, ids)
    await assertPending(work)
    const [timer] = worker.timers
    assert.ok(timer && timer.ms <= 1000)
    timer.fire()
    assert.deepEqual(await work, display)
  })

  test(`a ${kind} push waits for the list and closes ended notifications before the timer fires`, async () => {
    const worker = startWorker()
    worker.shown.add('n1')
    const list = worker.registration.getNotifications
    const pending = Promise.withResolvers<Shown[]>()
    worker.registration.getNotifications = () => pending.promise
    const work = push(worker, ids)
    await assertPending(work)
    pending.resolve(list())
    assert.deepEqual(await work, [...display, ['close', 'n1']])
  })
}

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

let pages = 0
const hash = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex')

function browser(t: TestContext, { chromium = true, hasPush = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const permission = { permission: 'granted' }
  const storage = new Map<string, string>()
  const locks = new Map<string, Promise<void>>()
  const server = {
    hashes: [] as string[],
    posts: 0,
    checks: 0,
    save: true,
    reachable: false,
    beforeList: async () => {},
  }
  const manager = {
    endpoint: '',
    calls: 0,
    removed: 0,
    before: async () => {},
    async subscribe() {
      const endpoint = this.endpoint || 'device-' + (this.calls + 1)
      this.calls++
      await this.before()
      this.endpoint = endpoint
      return subscription(endpoint)
    },
    async getSubscription() {
      return this.endpoint ? subscription(this.endpoint) : null
    },
  }
  function subscription(endpoint: string) {
    return {
      endpoint,
      toJSON: () => ({ endpoint, keys: { p256dh: 'public', auth: 'auth' } }),
      async unsubscribe() {
        manager.removed++
        if (manager.endpoint === endpoint) manager.endpoint = ''
      },
    }
  }
  const navigator = {
    userAgent: 'Browser 1',
    ...(chromium && { userAgentData: { mobile: false, brands: [] } }),
    onLine: true,
    serviceWorker: {
      addEventListener() {},
      register() {},
      ready: { pushManager: manager, getNotifications: async () => [] },
    },
    locks: {
      async request(name: string, options: LockOptions, run: (lock: object | null) => Promise<void>) {
        const previous = locks.get(name)
        if (previous && options.ifAvailable) return run(null)
        const next = Promise.withResolvers<void>()
        locks.set(name, next.promise)
        try {
          await previous
          await run({})
        } finally {
          if (locks.get(name) === next.promise) locks.delete(name)
          next.resolve()
        }
      },
    },
  }
  const globals = {
    navigator,
    window: hasPush ? { PushManager: manager } : {},
    Notification: permission,
    location: { pathname: '/n', search: '' },
    history: { state: null },
    performance: { now: () => now },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    async fetch(url: string, options: RequestInit) {
      switch (url) {
        case '/api/push':
          await server.beforeList()
          return Response.json({
            available: true, publicKey: 'key', subscriptions: server.hashes.map((endpointHash) => ({ endpointHash })),
          })
        case '/api/push/check':
          server.checks++
          return Response.json({ reachable: server.reachable })
        case '/api/push/subscriptions':
          server.posts++
          if (!server.save) return Response.json({ error: { message: 'Save failed' } }, { status: 500 })
          server.hashes.push(hash(JSON.parse(String(options.body)).endpoint))
          return Response.json({})
        case '/api/state':
          return Response.json({ projects: [], tickets: [], counts: {} })
        case '/api/notifications':
          return Response.json([])
        default:
          throw new Error(url)
      }
    },
  }
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  async function open() {
    const file = '../web/push.ts?page=' + ++pages
    const page = (await import(file)) as typeof import('../web/push.ts')
    const { problem } = await import('../web/state.ts')
    problem.value = ''
    await page.startPush()
    return { ...page, problem }
  }
  async function passLimit() {
    await setImmediate()
    now += 90_000
    t.mock.timers.tick(90_000)
  }
  return { manager, server, permission, navigator, locks, storage, open, passLimit }
}

test('the silent test needs permission, runs once and never sends its subscription', async (t) => {
  const { open, permission, manager, server } = browser(t)
  const p = await open()
  for (const value of ['default', 'denied']) {
    permission.permission = value
    await p.testPush()
  }
  permission.permission = 'granted'
  p.busy.value = true
  await p.testPush()
  p.busy.value = false
  assert.equal(manager.calls, 0)
  await Promise.all([p.testPush(), p.testPush()])
  await p.testPush()
  await (await open()).testPush()
  assert.equal(manager.calls, 1)
  assert.equal(server.posts, 0)
  assert.equal(manager.endpoint, '')
  assert.equal(manager.removed, 1)
})

test('the test skips a subscription that is already there', async (t) => {
  const { open, manager, server } = browser(t)
  manager.endpoint = 'listed'
  server.hashes.push(hash(manager.endpoint))
  await (await open()).testPush()
  assert.equal(manager.calls, 0)
  assert.equal(manager.removed, 0)
})

test('the test keeps a subscription the server lists by the end', async (t) => {
  const { open, manager, server } = browser(t)
  manager.before = async () => { server.hashes.push(hash('device-1')) }
  const p = await open()
  await p.testPush()
  assert.equal(manager.calls, 1)
  assert.equal(manager.removed, 0)
  assert.equal(server.posts, 0)
  assert.equal(p.ownHash.value, hash(manager.endpoint))
})

test('the next load removes an unlisted subscription left by a closed page', async (t) => {
  const { open, manager } = browser(t)
  manager.endpoint = 'left'
  await open()
  assert.equal(manager.removed, 1)
  assert.equal(manager.endpoint, '')
})

test('without Chromium the test does not run', async (t) => {
  const { open, manager } = browser(t, { chromium: false })
  await (await open()).testPush()
  assert.equal(manager.calls, 0)
})

test('without PushManager the switch is gray', async (t) => {
  const { open, permission } = browser(t, { hasPush: false })
  permission.permission = 'denied'
  const p = await open()
  assert.ok(p.noPush.value)
  assert.equal(p.blocked.value, false)
})

test('a tap asks at once and a missing service gives no error or post', async (t) => {
  const { open, permission, manager, server } = browser(t)
  permission.permission = 'default'
  manager.before = async () => { throw new DOMException('Registration failed - push service not available', 'AbortError') }
  const p = await open()
  const tap = p.turnOn()
  assert.equal(manager.calls, 1)
  await tap
  assert.ok(p.noPush.value)
  assert.equal(p.busy.value, false)
  assert.equal(p.problem.value, '')
  assert.equal(server.posts, 0)
})

test('a refusal stays blocked', async (t) => {
  const { open, permission, manager } = browser(t)
  permission.permission = 'default'
  manager.before = async () => {
    permission.permission = 'denied'
    throw new DOMException('Denied', 'NotAllowedError')
  }
  const p = await open()
  await p.turnOn()
  assert.ok(p.blocked.value)
  assert.equal(p.noPush.value, false)
  assert.equal(p.problem.value, '')
})

for (const same of [true, false]) {
  test('a tap during a test in ' + (same ? 'the same tab' : 'another tab') + ' saves the address the browser kept', async (t) => {
    const { open, manager, server } = browser(t)
    const a = await open()
    const b = same ? a : await open()
    const hold = Promise.withResolvers<void>()
    manager.before = () => hold.promise
    const testing = a.testPush()
    await setImmediate()
    assert.equal(manager.calls, 1)
    const tap = b.turnOn()
    await setImmediate()
    assert.equal(manager.calls, 1)
    hold.resolve()
    await Promise.all([testing, tap])
    assert.equal(manager.removed, same ? 0 : 1)
    assert.ok(manager.endpoint)
    assert.deepEqual(server.hashes, [hash(manager.endpoint)])
    assert.equal(b.ownHash.value, hash(manager.endpoint))
    assert.equal(b.busy.value, false)
  })
}

test('a test skips the lock of a tap in another tab', async (t) => {
  const { open, manager } = browser(t)
  const a = await open()
  const b = await open()
  const hold = Promise.withResolvers<void>()
  manager.before = () => hold.promise
  const tap = a.turnOn()
  await b.testPush()
  hold.resolve()
  await tap
  assert.equal(manager.calls, 1)
})

for (const place of ['test', 'tap', 'retry']) {
  test('a pending subscription releases both locks after 90 seconds in the ' + place, async (t) => {
    const { open, manager, server, locks, passLimit } = browser(t)
    const p = await open()
    if (place === 'retry') manager.getSubscription = async () => null
    manager.before = async () => {
      if (place !== 'retry' || manager.calls > 1) await new Promise(() => {})
    }
    const result = place === 'test' ? p.testPush() : p.turnOn()
    await passLimit()
    await result
    assert.equal(locks.size, 0)
    assert.equal(p.busy.value, false)
    assert.equal(p.noPush.value, false)
    assert.equal(server.posts, 0)
    assert.equal(server.checks, place === 'retry' ? 0 : 1)
    assert.equal(p.problem.value, place === 'test' ? '' : 'The browser did not answer. Try again.')
  })
}

test('a tap that stays offline releases the lock after 90 seconds without a check', async (t) => {
  const { open, manager, server, navigator, storage, locks, passLimit } = browser(t)
  navigator.onLine = false
  manager.before = () => new Promise(() => {})
  const p = await open()
  const tap = p.turnOn()
  await passLimit()
  await setImmediate()
  assert.equal(p.busy.value, false)
  assert.equal(locks.size, 0)
  await tap
  assert.equal(p.problem.value, 'The browser did not answer. Try again.')
  assert.equal(p.noPush.value, false)
  assert.equal(server.checks, 0)
  assert.equal(storage.has('push-support'), false)
})

test('a save error keeps the switch usable', async (t) => {
  const { open, manager, server } = browser(t)
  server.save = false
  const p = await open()
  await p.turnOn()
  assert.equal(p.problem.value, 'Save failed')
  assert.equal(p.noPush.value, false)
  assert.equal(p.busy.value, false)
  assert.equal(manager.endpoint, '')
})

test('a tap reuses a silent subscription still pending after the limit', async (t) => {
  const { open, manager, server, passLimit } = browser(t)
  const p = await open()
  const hold = Promise.withResolvers<void>()
  manager.before = () => hold.promise
  const testing = p.testPush()
  await passLimit()
  await testing
  assert.equal(server.checks, 1)
  const tap = p.turnOn()
  await setImmediate()
  hold.resolve()
  await tap
  assert.equal(manager.calls, 1)
  assert.ok(manager.endpoint)
  assert.deepEqual(server.hashes, [hash(manager.endpoint)])
})

test('a permission question leaves the other tab free to save', async (t) => {
  const { open, manager, permission, server } = browser(t)
  const a = await open()
  const b = await open()
  permission.permission = 'default'
  const question = Promise.withResolvers<void>()
  manager.before = () => question.promise
  const asking = a.turnOn()
  await setImmediate()
  manager.before = async () => {}
  permission.permission = 'granted'
  const tap = b.turnOn()
  await setImmediate()
  assert.equal(server.posts, 1)
  await tap
  assert.deepEqual(server.hashes, [hash(manager.endpoint)])
  question.reject(new DOMException('Denied', 'NotAllowedError'))
  await asking
  assert.equal(a.busy.value, false)
})

test('a delayed final list does not clear busy for the next tap', async (t) => {
  const { open, manager, server } = browser(t)
  const p = await open()
  const list = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  server.beforeList = () => {
    started.resolve()
    return list.promise
  }
  const first = p.turnOn()
  await started.promise
  assert.equal(p.busy.value, false)
  const hold = Promise.withResolvers<void>()
  manager.before = () => hold.promise
  const second = p.turnOn()
  list.resolve()
  await first
  assert.equal(p.busy.value, true)
  hold.resolve()
  await second
  assert.equal(p.busy.value, false)
})

test('an error taking the subscription lock clears busy', async (t) => {
  const { open, navigator } = browser(t)
  const p = await open()
  navigator.locks.request = async () => { throw new Error('Lock failed') }
  await assert.rejects(p.turnOn(), /Lock failed/)
  assert.equal(p.busy.value, false)
})

test('a silent test with an unclear error runs only once per page', async (t) => {
  const { open, manager, storage } = browser(t)
  const p = await open()
  manager.before = async () => { throw new Error('No connection') }
  await p.testPush()
  assert.equal(storage.has('push-support'), false)
  await p.testPush()
  assert.equal(manager.calls, 1)
})

test('silence with a reachable service stores none and turns the switch gray', async (t) => {
  const { open, manager, server, storage, passLimit } = browser(t)
  server.reachable = true
  manager.before = () => new Promise(() => {})
  const p = await open()
  const testing = p.testPush()
  await passLimit()
  await testing
  assert.equal(server.checks, 1)
  assert.ok(p.noPush.value)
  assert.deepEqual(JSON.parse(storage.get('push-support')!), { version: 'Browser 1', state: 'none' })
})

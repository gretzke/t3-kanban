import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { isDesktopChromium } from '../web/device.ts'
import { pushLine, pushSupport, type PushBrowser } from '../web/push-support.ts'

const saved = (state: string) => JSON.stringify({ version: '1', state })
const unavailable = 'Registration failed - push service not available'
const failed = 'Registration failed - push service error'
const timeout = 'The browser did not answer. Try again.'
const abort = (text: string) => new DOMException(text, 'AbortError')

function page(options: Partial<PushBrowser> = {}, entry: string | null = null) {
  let time = 0
  let checks = 0
  let late = 0
  let wake: () => void
  const support = pushSupport({
    version: '1',
    isChromium: true,
    isDesktopChromium: true,
    storage: () => ({
      getItem(key) {
        assert.equal(key, 'push-support')
        return entry
      },
      setItem(key, value) {
        assert.equal(key, 'push-support')
        entry = value
      },
    }),
    isAllowed: () => true,
    isOnline: () => true,
    isConnected: async () => ++checks > 0,
    now: () => time,
    wait: (ms) => {
      assert.equal(ms, 1000)
      return new Promise((resolve) => (wake = resolve))
    },
    ...options,
  })
  const subscription = Promise.withResolvers<void>()
  const answer = support.follow(subscription.promise, () => late++)
  return {
    ...support, ...subscription, answer,
    read: () => ({ checks, late, entry }),
    async pass(ms: number) {
      time += ms
      wake()
      await setImmediate()
    },
  }
}

test('the time and silence count only on desktop Chromium outside Edge', () => {
  const device = (mobile: boolean, brand: string, platform = 'Linux') => ({
    userAgentData: { mobile, platform, brands: [{ brand: 'Chromium' }, { brand }] },
  })
  assert.equal(isDesktopChromium({}), false)
  assert.equal(isDesktopChromium(device(false, 'Browser')), true)
  assert.equal(isDesktopChromium(device(false, 'Microsoft Edge')), false)
  assert.equal(isDesktopChromium(device(true, 'Browser')), false)
  assert.equal(isDesktopChromium(device(false, 'Browser', 'Android')), false)
})

test('a success corrects a stored result in this version', async () => {
  const p = page({}, saved('none'))
  assert.ok(p.missing.value)
  p.resolve()
  assert.equal(await p.answer, 'works')
  assert.ok(p.works())
  assert.equal(p.missing.value, false)
  assert.equal(p.read().entry, saved('works'))
})

test('only clear errors count as a missing service', async () => {
  const other = { isChromium: false, isDesktopChromium: false }
  const mobile = { isDesktopChromium: false }
  const prompt = { isAllowed: () => false }
  const cases: [Error, Partial<PushBrowser>, number, boolean, string?][] = [
    [abort(unavailable), prompt, 0, true],
    [abort(unavailable), mobile, 0, true],
    [abort(unavailable), other, 0, false],
    [abort(failed), other, 0, false],
    [abort(failed), mobile, 0, false],
    [abort(failed), prompt, 0, false],
    [abort(failed), {}, 0, false, saved('works')],
    [abort(failed), {}, 1999, true],
    [abort(failed), {}, 2000, false],
    [abort(failed), {}, 30_000, false],
    [abort('Network error'), {}, 0, false],
    [new Error(unavailable), {}, 0, false],
    [new DOMException(failed, 'NotAllowedError'), {}, 0, false],
  ]
  for (const [error, options, time, missing, entry = null] of cases) {
    const p = page(options, entry)
    if (time) await p.pass(time)
    p.reject(error)
    assert.equal(await p.answer, missing ? 'none' : error)
    assert.equal(p.missing.value, missing)
    assert.equal(p.read().entry, missing ? saved('none') : entry)
  }
})

test('the time of the permission question does not count', async () => {
  let allowed = false
  const p = page({ isAllowed: () => allowed })
  await p.pass(120_000)
  allowed = true
  p.reject(abort(failed))
  assert.equal(await p.answer, 'none')

  allowed = false
  const q = page({ isAllowed: () => allowed })
  await q.pass(120_000)
  allowed = true
  await q.pass(1000)
  await q.pass(89_999)
  assert.equal(q.read().checks, 0)
  await q.pass(1)
  assert.equal(await q.answer, 'none')
  assert.equal(q.read().checks, 1)
})

test('an offline interval skips the connection check without extending the wait', async () => {
  let online = true
  const p = page({ isOnline: () => online })
  await p.pass(30_000)
  online = false
  await p.pass(10_000)
  online = true
  await p.pass(50_000)
  assert.deepEqual(await Promise.race([p.answer, setImmediate('pending')]), new Error(timeout))
  assert.deepEqual(p.read(), { checks: 0, late: 0, entry: null })
  p.resolve()
  await setImmediate()
  assert.deepEqual(p.read(), { checks: 0, late: 1, entry: saved('works') })
})

test('an offline wait keeps a known missing service', async () => {
  const p = page({ isOnline: () => false }, saved('none'))
  await p.pass(90_000)
  assert.equal(await Promise.race([p.answer, setImmediate('pending')]), 'none')
  assert.deepEqual(p.read(), { checks: 0, late: 0, entry: saved('none') })
})

test('an offline interval does not make a late service error count as instant', async () => {
  let online = true
  const p = page({ isOnline: () => online })
  online = false
  await p.pass(30_000)
  online = true
  const error = abort(failed)
  p.reject(error)
  assert.equal(await p.answer, error)
  assert.equal(p.read().entry, null)
})

test('a late error on a reused subscription does not count as an instant answer', async () => {
  const p = page({ isConnected: async () => false })
  await p.pass(90_000)
  assert.deepEqual(await p.answer, new Error(timeout))
  const retry = p.follow(p.promise, () => {})
  await p.pass(1000)
  const error = abort(failed)
  p.reject(error)
  assert.equal(await retry, error)
  assert.equal(p.missing.value, false)
  assert.equal(p.read().entry, null)
})

test('silence without proof of a connection or with a previous success stays an error', async () => {
  const cases: [Partial<PushBrowser>, string?][] = [
    [{ isConnected: async () => false }],
    [{ isConnected: async () => { throw new Error('No server') } }],
    [{ isChromium: false, isDesktopChromium: false }],
    [{ isDesktopChromium: false }],
    [{}, saved('works')],
  ]
  for (const [options, entry = null] of cases) {
    const p = page(options, entry)
    await p.pass(90_000)
    assert.deepEqual(await p.answer, new Error(timeout))
    p.reject(abort(unavailable))
    await setImmediate()
    assert.deepEqual(p.read(), { checks: 0, late: 0, entry })
    assert.equal(p.missing.value, false)
  }
})

test('silence checks the connection once unless the missing service is known, and a late success counts', async () => {
  for (const entry of [null, saved('none')]) {
    const p = page({}, entry)
    await p.pass(90_000)
    assert.equal(await p.answer, 'none')
    assert.ok(p.missing.value)
    assert.deepEqual(p.read(), { checks: entry ? 0 : 1, late: 0, entry: saved('none') })
    p.resolve()
    await setImmediate()
    assert.ok(p.works())
    assert.equal(p.missing.value, false)
    assert.equal(p.read().late, 1)
    assert.equal(p.read().entry, saved('works'))
  }
})

test('a late success wins during the connection check', async () => {
  const check = Promise.withResolvers<boolean>()
  const p = page({ isConnected: () => check.promise })
  await p.pass(90_000)
  p.resolve()
  check.resolve(true)
  assert.equal(await p.answer, 'works')
  assert.deepEqual(p.read(), { checks: 0, late: 1, entry: saved('works') })
  assert.equal(p.missing.value, false)
})

test('another version or a broken entry is unknown, and the page works without storage', async () => {
  const fail = (): never => { throw new Error('Blocked') }
  for (const entry of ['{', 'null', saved('other'), saved('none'), saved('works')]) {
    const p = page({ version: entry.includes('other') ? '1' : '2' }, entry)
    assert.equal(p.missing.value || p.works(), false)
    p.resolve()
    assert.equal(await p.answer, 'works')
  }
  for (const storage of [fail, () => ({ getItem: fail, setItem: fail }), () => ({ getItem: () => null, setItem: fail })]) {
    const p = page({ storage })
    assert.equal(p.missing.value, false)
    p.reject(abort(unavailable))
    assert.equal(await p.answer, 'none')
    assert.ok(p.missing.value)
  }
})

test('the push line shows one of the hint, the reason for a block, or the switch', () => {
  const normal = { needsHomeScreen: false, available: true, canPush: true, noPush: false, blocked: false, own: false }
  const cases: [Partial<Parameters<typeof pushLine>[0]>, ReturnType<typeof pushLine>][] = [
    [{ needsHomeScreen: true, noPush: true, available: false }, 'hint'],
    [{ available: undefined, noPush: true }, null],
    [{ available: false }, null],
    [{ canPush: false }, null],
    [{ blocked: true, noPush: true }, 'blocked'],
    [{ canPush: false, noPush: true }, 'gray'],
    [{ noPush: true }, 'gray'],
    [{ blocked: true, noPush: true, own: true }, 'switch'],
    [{}, 'switch'],
  ]
  for (const [state, expected] of cases) assert.equal(pushLine({ ...normal, ...state }), expected)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Settings, SettingsView } from '../src/shared/types.ts'
import { limitText, settingsStore, thresholdError } from '../web/settings.ts'

const initial: SettingsView = {
  theme: 't3', appearance: 't3', tokenSaver: 'off', archiveDoneDays: 7,
  tokenSaverAuto: { aheadOn: 10, aheadOff: 5, urgentLeft: 15 },
  tokenSaverState: { isOn: false, accounts: [] },
}

test('slow settings writes keep the latest choice pending and apply each response before refreshing', async () => {
  const first = Promise.withResolvers<void>()
  const calls: Partial<Settings>[] = []
  const saved: Settings[] = []
  let current = initial
  const store = settingsStore(async (change) => {
    calls.push(change)
    if (calls.length === 1) await first.promise
    current = { ...current, ...change }
    return current
  }, () => saved.push(store.settings.value!))

  const iris = store.save('theme', 'iris')
  const grove = store.save('theme', 'grove')
  const ocean = store.save('theme', 'ocean')
  const archive = store.save('archiveDoneDays', null)
  await Promise.resolve()
  assert.deepEqual(calls, [{ theme: 'iris' }])
  first.resolve()
  await iris
  assert.deepEqual(store.pending.value, { theme: 'ocean', archiveDoneDays: null })
  await Promise.all([grove, ocean, archive])
  assert.deepEqual(saved.map((s) => s.theme), ['iris', 'grove', 'ocean', 'ocean'])
  assert.deepEqual(store.settings.value, { ...initial, theme: 'ocean', archiveDoneDays: null })
  assert.deepEqual(store.pending.value, {})
})

test('only saving the failed field clears its error, even after dismissing the global alert', async () => {
  const store = settingsStore(async (change) => {
    if (change.theme === 'iris' || change.archiveDoneDays === 7) throw new Error('Offline')
    return { ...initial, ...change }
  }, () => {})
  await Promise.all([store.save('theme', 'iris'), store.save('appearance', 'dark')])
  assert.match(store.alert.value, /Theme.*Offline/)
  assert.equal(store.settings.value?.appearance, 'dark')
  store.dismiss()
  assert.equal(store.alert.value, '')
  assert.match(store.errors.value.theme!, /Offline/)
  await store.save('archiveDoneDays', 7)
  assert.match(store.alert.value, /Archive.*Offline/)
  assert.doesNotMatch(store.alert.value, /Theme/)
  assert.match(store.errors.value.theme!, /Offline/)
  await store.save('theme', 'grove')
  assert.equal(store.errors.value.theme, undefined)
  assert.match(store.alert.value, /Archive.*Offline/)
  await store.save('theme', 'iris')
  assert.match(store.alert.value, /Theme.*Offline/)
})

test('the token saver sign can follow the saved value while a new choice waits or fails', async () => {
  const store = settingsStore(async (change) => {
    if (change.tokenSaver === 'off') throw new Error('Offline')
    return { ...initial, ...change }
  }, () => {})
  await store.save('tokenSaver', 'on')
  const saving = store.save('tokenSaver', 'off')
  assert.equal(store.pending.value.tokenSaver, 'off')
  assert.equal(store.settings.value?.tokenSaver, 'on')
  await saving
  assert.equal(store.pending.value.tokenSaver, undefined)
  assert.equal(store.settings.value?.tokenSaver, 'on')
  assert.match(store.errors.value.tokenSaver!, /Token saver.*Offline/)
})

test('Auto validates against the pending thresholds while a previous change waits', async () => {
  const first = Promise.withResolvers<void>()
  const calls: Partial<Settings>[] = []
  const store = settingsStore(async (change) => {
    calls.push(change)
    await first.promise
    return { ...initial, ...change }
  }, () => {})
  store.settings.value = { ...initial, tokenSaver: 'auto' }
  assert.equal(store.showTokenSaver.value, false)
  const on = store.saveThreshold('aheadOn', 18)
  const off = store.saveThreshold('aheadOff', 12)
  const low = store.saveThreshold('urgentLeft', 25)
  await Promise.resolve()
  const current = store.thresholds.value!
  assert.deepEqual(current, { aheadOn: 18, aheadOff: 12, urgentLeft: 25 })
  assert.equal(thresholdError(current, 'aheadOn', 12), 'Must be higher than 12')
  assert.equal(thresholdError(current, 'aheadOff', 18), 'Must be lower than 18')
  assert.equal(thresholdError(current, 'aheadOn', 0), '1 to 100')
  assert.equal(thresholdError(current, 'aheadOff', -1), '0 to 100')
  assert.equal(thresholdError(current, 'urgentLeft', 2.5), '0 to 100')
  assert.equal(thresholdError(current, 'urgentLeft', NaN), '0 to 100')
  assert.equal(thresholdError(current, 'aheadOff', 17), null)
  assert.equal(store.saveThreshold('aheadOff', 20), undefined)
  assert.equal(calls.length, 1)
  first.resolve()
  await Promise.all([on, off, low])
  assert.equal(calls.length, 3)
  assert.deepEqual(store.settings.value.tokenSaverAuto, current)
  assert.deepEqual(store.pending.value, {})
  store.settings.value = { ...initial, tokenSaver: 'auto', tokenSaverState: { isOn: true, accounts: [] } }
  assert.equal(store.showTokenSaver.value, true)
})

test('the weekly limit has readable numbers, or the reason they are absent', () => {
  const account = { id: 'a', name: 'Example', used: 75.1, elapsed: 49.9, left: 24.9, resetsAt: new Date().toISOString(), checkedAt: null }
  const text = limitText({ ...account, status: 'ok' })
  assert.deepEqual(text.slice(0, 2), ['75% used', '50% of week'])
  assert.match(text[2]!, /[A-Za-z]+ \d\d:\d\d/)
  assert.deepEqual(limitText({ ...account, status: 'none' }), ['No weekly limit'])
  assert.deepEqual(limitText({ ...account, status: 'missing' }), ['No current value'])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Settings } from '../src/shared/types.ts'
import { settingsStore } from '../web/settings.ts'

const initial: Settings = { theme: 't3', appearance: 't3', tokenSaver: 'off', archiveDoneDays: 7 }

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

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { transformSync } from 'esbuild'
import { h, options } from 'preact'
import { render } from 'preact-render-to-string'
import { fakeBrowser, settle } from './fake-page.ts'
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

test('the rendered settings save both thresholds when one edit makes the other valid', async (t) => {
  let saved: SettingsView = { ...initial, tokenSaver: 'auto' }
  const empty = { used: null, elapsed: null, left: null, resetsAt: null, checkedAt: null }
  saved.tokenSaverState = { isOn: false, accounts: [
    { ...empty, id: 'a', name: 'Studio', status: 'ok', used: 75, elapsed: 50, left: 25, resetsAt: new Date().toISOString() },
    { ...empty, id: 'b', name: 'Workshop', status: 'none' },
    { ...empty, id: 'c', name: 'Notebook', status: 'missing' },
  ] }
  const board = { projects: [], tickets: [], standing: [] }
  const writes: Partial<Settings>[] = []
  fakeBrowser(t, '/', {}, {
    navigator: { userAgent: 'Example', platform: 'Example' },
    async fetch(url: string, { method, body }: RequestInit) {
      if (url === '/api/state') return Response.json(board)
      if (url !== '/api/settings') return Response.json([])
      if (method === 'PUT') {
        const change = JSON.parse(String(body))
        writes.push(change)
        saved = { ...saved, ...change }
      }
      return Response.json(saved)
    },
  })
  // Node loads .ts itself. Use the existing JSX transform for the components.
  const hook = registerHooks({
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
      if (!url.endsWith('.tsx')) return next(url, context)
      const source = transformSync(readFileSync(new URL(url), 'utf8'), {
        loader: 'tsx', jsx: 'automatic', jsxImportSource: 'preact', format: 'esm',
      }).code
      return { format: 'module', source, shortCircuit: true }
    },
  })
  t.after(() => hook.deregister())
  const { ThemeSettings } = await import('../web/theme-settings.tsx')
  const { Board } = await import('../web/board.tsx')
  const { preferences, refresh } = await import('../web/state.ts')
  await refresh()
  assert.doesNotMatch(render(h(Board, {})), /class="token-saver"/)
  saved = { ...saved, tokenSaverState: { ...saved.tokenSaverState, isOn: true } }
  await refresh()
  assert.match(render(h(Board, {})), /class="token-saver"/)

  // Keep the actual input handlers from each render so that a change goes through the store and the API.
  type Input = { value: number; onInput: (event: object) => void; onChange: (event: object) => void }
  const fields: Input[] = []
  const vnode = options.vnode
  options.vnode = (node) => {
    vnode?.(node)
    if (node.type === 'input') fields.push(node.props as unknown as Input)
  }
  t.after(() => { options.vnode = vnode })
  const settings = () => {
    fields.length = 0
    return render(h(ThemeSettings, { close() {} }))
  }
  const edit = async (index: number, value: number) => {
    const event = { currentTarget: { value: String(value), valueAsNumber: value } }
    fields[index].onInput(event)
    fields[index].onChange(event)
    await settle()
    return settings()
  }
  const html = settings()
  assert.equal(fields.length, 3)
  assert.match(html, /Turn on at.*points ahead.*Turn off at.*points ahead.*Only urgent below.*% left/)
  assert.match(html, /Studio.*75% used.*50% of week.*Workshop.*No weekly limit.*Notebook.*No current value/)
  assert.match(await edit(1, 12), /Must be lower than 10/)
  assert.equal(writes.length, 0)
  assert.doesNotMatch(await edit(0, 15), /role="alert"/)
  assert.deepEqual(fields.map((field) => field.value), [15, 12, 15])
  assert.deepEqual(saved.tokenSaverAuto, { aheadOn: 15, aheadOff: 12, urgentLeft: 15 })
  await preferences.save('tokenSaverAuto', initial.tokenSaverAuto)
  await settle()
  settings()
  assert.match(await edit(0, 3), /Must be higher than 5/)
  assert.doesNotMatch(await edit(1, 2), /role="alert"/)
  assert.deepEqual(fields.map((field) => field.value), [3, 2, 15])
  assert.deepEqual(saved.tokenSaverAuto, { aheadOn: 3, aheadOff: 2, urgentLeft: 15 })
})

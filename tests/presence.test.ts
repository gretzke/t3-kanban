import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPresence, readPresence } from '../src/server/presence.ts'

const idle = (ns: string) => `+-o IOHIDSystem  <class IOHIDSystem>
    {
      "HIDIdleTime" = ${ns}
    }`
const lock = (value: string) => `+-o Root  <class IORegistryEntry>
    {
      "IOConsoleUsers" = ({"kCGSSessionUserNameKey"="test-user"})
      "IOConsoleLocked" = ${value}
    }`

test('both readings start together and the last input counts for less than two minutes', async () => {
  const calls: string[] = []
  let ns = '119999000000'
  let locked = 'No'
  const run = async (file: string, args: string[]) => {
    calls.push([file, ...args].join(' '))
    return args.at(-1) === 'HIDIdleTime' ? idle(ns) : lock(locked)
  }
  const reading = readPresence(run)
  assert.deepEqual(calls, [
    '/usr/sbin/ioreg -r -d 1 -w 0 -c IOHIDSystem -k HIDIdleTime',
    '/usr/sbin/ioreg -d 1 -w 0 -k IOConsoleLocked',
  ])
  assert.deepEqual(await reading, { idleMs: 119_999, isLocked: false })
  const present = createPresence(() => {}, run)
  assert.equal(await present(), true)
  ns = '120000000000'
  assert.equal(await present(), false)
  ns = '0'
  locked = 'Yes'
  assert.equal(await present(), false)
})

test('a broken signal gives one warning until it works again, without the output of ioreg', async () => {
  const logs: unknown[] = []
  let time = idle('0')
  let state = lock('No')
  const present = createPresence((...args) => logs.push(args), async (_, args) => {
    if (args.at(-1) === 'HIDIdleTime') return time
    if (!state) throw new Error('Command failed for test-user')
    return state
  })
  for (const [reason, badTime, badState] of [
    ['No idle time', idle('123 extra'), lock('No')],
    ['No lock state', idle('0'), lock('No extra')],
    ['ioreg failed', idle('0'), ''],
  ]) {
    time = badTime
    state = badState
    assert.equal(await present(), false)
    assert.equal(await present(), false)
    assert.deepEqual(logs.splice(0), [['warn', 'presence.unreadable', { reason }]])
    time = idle('0')
    state = lock('No')
    assert.equal(await present(), true)
  }
})

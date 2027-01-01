import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/server/config.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { createFakeT3, temporaryFolder, waitFor } from './harness.ts'

function t3With(t: TestContext, script: string, t3CallMs = 60_000): T3Cli {
  const folder = temporaryFolder(t)
  const t3Command = join(folder, 't3')
  writeFileSync(t3Command, `#!/bin/sh\n${script}\n`)
  chmodSync(t3Command, 0o755)
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ t3Command, timing: { t3CallMs } }))
  return new T3Cli(loadConfig(folder).config, folder)
}

test('a child of t3 that keeps the output open does not keep the call open', async (t) => {
  const startedAt = Date.now()
  const listed = await t3With(t, 'sleep 60 &\necho "[]"').listThreads('demo')
  assert.deepEqual(listed, { ok: true, data: [] })
  assert.ok(Date.now() - startedAt < 50_000)
})

test('a killed t3 whose child keeps the output open gives its place back', async (t) => {
  const startedAt = Date.now()
  const t3 = t3With(t, 'sleep 60 &\nwait', 200)
  const results = await Promise.all(Array.from({ length: 4 }, () => t3.listThreads('demo')))
  for (const result of results) assert.deepEqual(result, { ok: false, error: 't3 thread list took too long' })
  assert.ok(Date.now() - startedAt < 50_000)
})

test('an urgent call passes three busy places without giving a fourth place to ordinary calls', async (t) => {
  const t3 = t3With(t, 'exit 1')
  const running: number[] = []
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>())
  const calls = gates.map(({ promise }, id) => t3.inOnePlace(async () => {
    running.push(id)
    await promise
    running.splice(running.indexOf(id), 1)
  }, { isUrgent: id === 4 }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(running, [0, 1, 2, 4])
  gates[4]!.resolve()
  await calls[4]
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(running, [0, 1, 2])
  gates[0]!.resolve()
  await calls[0]
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(running, [1, 2, 3])
  for (const gate of gates) gate.resolve()
  await Promise.all(calls)
})

test('stop waits for an urgent call and refuses later urgent calls', async (t) => {
  const t3 = t3With(t, 'exit 1')
  const gate = Promise.withResolvers<void>()
  const call = t3.inOnePlace(() => gate.promise, { isUrgent: true })
  let stopped = false
  const stop = t3.stop().then(() => (stopped = true))
  let entered = false
  void t3.inOnePlace(async () => (entered = true), { isUrgent: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stopped, false)
  gate.resolve()
  await Promise.all([stop, call])
  assert.equal(entered, false)
})

test('recovery of an expired start leaves Web and this server’s own processes alone', async (t) => {
  const folder = temporaryFolder(t)
  const project = crypto.randomUUID()
  const { t3, command } = createFakeT3(join(folder, 'fake'), [{ id: project, root: '/tmp/demo', title: '東京' }])
  t3.allowStart()
  t3.behave({ start: { isHeld: true } })
  const config = { ...loadConfig(folder).config, t3Command: command }
  const old = new T3Cli(config, folder)
  const current = new T3Cli(config, folder)
  const start = (cli: T3Cli, title: string) => cli.inOnePlace((calls) => calls.startThread(project, title, 'Message'))
  const main = start(old, '東京 orchestrator')
  const web = start(old, '東京 Web orchestrator')
  // ps can render different non-ASCII names alike. The pid must still protect our own call.
  const own = start(current, '大阪 orchestrator')
  await waitFor('three processes', () => t3.calls('start').length === 3)
  await current.waitForOldStart(project, '東京 orchestrator', new Date(0).toISOString())
  t3.behave({})
  assert.equal((await main).ok, false)
  assert.equal((await web).ok, true)
  assert.equal((await own).ok, true)
})

import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/server/config.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { temporaryFolder } from './harness.ts'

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

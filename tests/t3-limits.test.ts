import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readLimits } from '../src/server/t3-limits.ts'
import { temporaryFolder } from './harness.ts'

const time = new Date('2030-01-03T08:00:00Z')
const at = (minutes: number) => new Date(+time + minutes * 60_000).toISOString()
const weekly = { id: 'secondary', kind: 'weekly', usedPercent: 42, resetsAt: at(5040) }
const monthly = { kind: 'monthly', usedPercent: 56 }
const limits = (windows: unknown[], checkedAt = at(0)) => ({ checkedAt, windows })
const cache = (instanceId: string, usageLimits: object) => ({ instanceId, enabled: true, usageLimits })

test('only the general weekly limit and the name leave the cache', (t) => {
  const folder = temporaryFolder(t)
  const write = (id: string, fields: object) => writeFileSync(join(folder, id + '.json'), JSON.stringify(fields))
  write('a', {
    ...cache('a', limits([
      { ...weekly, id: 'seven_day', windowDurationMins: 10080 },
      { ...weekly, id: 'seven_day_small', usedPercent: 90 },
      { ...weekly, modelIds: ['small'], usedPercent: 98 },
      { ...weekly, providerIds: ['provider'], usedPercent: 99 },
    ], at(-1440))),
    displayName: '  Sample\nAccount  ', auth: { email: 'secret@example.org', token: 'example-secret' },
  })
  write('b', { ...cache('b', limits([
    { kind: 'five_hour', id: 'primary', usedPercent: 99 },
    { ...weekly, usedPercent: 90, resetsAt: at(60) },
    weekly, { ...weekly, usedPercent: 43 },
  ], at(5))), displayName: 'x'.repeat(90) })
  write('c', cache('c', limits([monthly])))
  write('d', { ...cache('d', limits([weekly])), enabled: false })
  write('e', cache('e', { unavailable: { reason: 'probeFailed', message: 'example-secret' } }))
  write('f', cache('f', limits([{ ...weekly, usedPercent: 101 }])))
  const ok = { status: 'ok', resetsAt: weekly.resetsAt, windowMs: 604800000 }
  assert.deepEqual(readLimits(folder, time), [
    { ...ok, id: 'a', name: 'Sample Account', used: 42, checkedAt: at(-1440) },
    { ...ok, id: 'b', name: 'x'.repeat(60), used: 43, checkedAt: at(5) },
    { id: 'c', name: 'c', status: 'none' },
    { id: 'd', name: 'd', status: 'disabled' },
    { id: 'e', name: 'e', status: 'missing' },
    { ...ok, id: 'f', name: 'f', used: 100, checkedAt: at(0) },
  ])
})

test('bad files and stale or incorrect values cannot start or clear a mode', (t) => {
  const folder = temporaryFolder(t)
  const path = join(folder, 'a.json')
  const good = cache('a', limits([weekly]))
  assert.deepEqual(readLimits(join(folder, 'absent'), time), [])
  assert.deepEqual(readLimits(folder, time), [])
  for (const data of [
    'not JSON', '[]', 'null', JSON.stringify(good) + ' '.repeat(1024 * 1024),
    JSON.stringify(good).replace('42', 'NaN'), JSON.stringify(good).replace('42', '1e500'),
    { ...good, instanceId: 'other' }, { ...good, enabled: 'true' },
    cache('a', { unavailable: { reason: 'unsupported' } }),
    ...[limits([]), limits([monthly], at(-1441)), limits([weekly], at(-1441)), limits([weekly], at(6)),
      limits([weekly], 'yesterday'), limits([{}]), limits([null])].map((value) => cache('a', value)),
    ...[
      { usedPercent: '99' }, { usedPercent: -1 }, { resetsAt: at(-1) }, { resetsAt: at(0) }, { resetsAt: at(10141) },
      { resetsAt: at(5000000) }, { resetsAt: false }, { windowDurationMins: 0 }, { windowDurationMins: '10080' },
    ].map((change) => cache('a', limits([monthly, { ...weekly, ...change }]))),
  ]) {
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
    assert.equal(readLimits(folder, time)[0]?.status, 'unlisted')
  }
  mkdirSync(join(folder, 'folder.json'))
  writeFileSync(join(folder, 'cache'), JSON.stringify(cache('link', limits([weekly]))))
  symlinkSync(join(folder, 'cache'), join(folder, 'link.json'))
  assert.deepEqual(readLimits(folder, time).map((value) => value.status), ['unlisted', 'unlisted', 'unlisted'])
})

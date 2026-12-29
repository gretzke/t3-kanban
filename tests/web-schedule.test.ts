import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { STATUSES } from '../src/shared/types.ts'
import { chooseColumn, chooseStart, draft } from '../web/forms.ts'
import { shortStart, startChange, startInput } from '../web/schedule.ts'

const summer = '2030-07-08T14:15'
const winter = Date.parse('2030-01-05T07:00Z')

test('a time selects Backlog, leaving Backlog clears it, and removal does not move the ticket', () => {
  const empty = draft('A', null)
  for (const status of STATUSES) {
    const scheduled = chooseStart(chooseColumn(empty, status), summer)
    assert.equal(scheduled.status, 'backlog')
    assert.equal(chooseColumn(scheduled, status).startInput, status === 'backlog' ? summer : '')
    assert.deepEqual(chooseStart(scheduled, ''), chooseColumn(empty, 'backlog'))
  }
})

test('draft keeps local input and a locked retry keeps the original instant and client id', () => {
  const data = chooseStart(draft('A', null), summer)
  assert.equal(draft('A', JSON.stringify(data)).startInput, summer)
  const retry = {
    clientId: data.clientId,
    projectId: 'A',
    title: 'Send',
    status: 'backlog',
    startAt: '2030-07-08T12:15:00.000Z',
  }
  const restored = draft('B', JSON.stringify({ ...data, retry }))
  assert.equal(restored.clientId, data.clientId)
  assert.deepEqual(restored.retry, retry)
  assert.equal(draft('A', JSON.stringify({ ...data, startInput: undefined })).startInput, '')
  assert.equal(draft('A', JSON.stringify({ ...data, status: 'todo' })).startInput, '')
})

test('local dates use the offset of that day and reject skipped and past times', (t) => {
  inBerlin(t)
  const instant = '2030-07-08T12:15:00.000Z'
  assert.equal(startInput(instant), summer)
  assert.deepEqual(startChange(summer, '', winter), { startAt: instant })
  assert.deepEqual(startChange('2030-01-05T08:01', '', winter), { startAt: '2030-01-05T07:01:00.000Z' })
  assert.match(startChange('2030-01-05T08:00', '', winter).error!, /future/)
  assert.match(startChange('2030-01-05T07:59', '', winter).error!, /future/)
  assert.match(startChange('2030-03-31T02:30', '', winter).error!, /clock change/)
  assert.deepEqual(startChange('', summer), { startAt: null })
  assert.deepEqual(startChange(''), {})
})

test('an unchanged second occurrence of the double hour never sends a new instant', (t) => {
  inBerlin(t)
  const second = '2030-10-27T01:30:18.000Z'
  const value = startInput(second)
  assert.equal(value, '2030-10-27T02:30')
  assert.deepEqual(startChange(value, value, winter), {})
  assert.deepEqual(startChange(value, value, Date.parse(second)), {})
  assert.deepEqual(startChange(value, '', winter), { startAt: '2030-10-27T00:30:00.000Z' })
})

test('short times use local calendar days over the clock change and New Year', (t) => {
  inBerlin(t)
  const now = new Date('2030-10-27T00:30+02:00')
  assert.equal(shortStart('2030-10-27T23:59+01:00', now), 'Today 23:59')
  assert.equal(shortStart('2030-10-27T23:01Z', now), 'Tomorrow 00:01')
  assert.equal(shortStart('2030-10-29T08:00Z', now), '29 Oct 09:00')
  assert.equal(shortStart('2031-01-03T08:10Z', now), '3 Jan 2031 09:10')
  assert.equal(shortStart('2030-12-31T23:10Z', new Date('2030-12-31T06:00Z')), 'Tomorrow, 1 Jan 2031 00:10')
})

function inBerlin(t: TestContext) {
  const original = process.env.TZ
  process.env.TZ = 'Europe/Berlin'
  t.after(() => {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  })
}

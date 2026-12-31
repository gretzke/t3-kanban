import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { STATUSES } from '../src/shared/types.ts'
import { Failure } from '../web/api.ts'
import { blankContent, chooseColumn, chooseStart, createRequest, needsExactRetry } from '../web/forms.ts'
import { formatDate } from '../web/dates.ts'
import { editStart, incompleteStart, isStartError, shortStart, startChange, startInput } from '../web/schedule.ts'

const summer = '2030-07-08T14:15'
const winter = Date.parse('2030-01-05T07:00Z')

test('a time selects Backlog, leaving Backlog clears it, and removal does not move the ticket', () => {
  const empty = blankContent('A')
  for (const status of STATUSES) {
    const scheduled = chooseStart(chooseColumn(empty, status), summer)
    assert.equal(scheduled.status, 'backlog')
    assert.equal(chooseColumn(scheduled, status).startInput, status === 'backlog' ? summer : '')
    assert.deepEqual(chooseStart(scheduled, ''), chooseColumn(empty, 'backlog'))
  }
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

test('dates and times use day first and the local 24-hour clock', (t) => {
  inBerlin(t)
  const date = new Date('2030-03-12T06:00:15Z')
  assert.equal(formatDate(date, 'date'), '12 Mar 2030')
  assert.equal(formatDate(date, 'time'), '07:00')
  assert.equal(formatDate(date, 'short'), '12 Mar, 07:00')
  assert.equal(formatDate(date, 'exact'), '12 Mar 2030, 07:00:15 GMT+1')

  const midnight = new Date('2030-09-01T00:00:00Z')
  process.env.TZ = 'UTC'
  assert.equal(formatDate(midnight, 'full'), '1 Sep 2030, 00:00')
  assert.equal(formatDate(midnight, 'exact'), '1 Sep 2030, 00:00 GMT')
  process.env.TZ = 'Asia/Kolkata'
  assert.equal(formatDate(midnight, 'exact'), '1 Sep 2030, 05:30 GMT+5:30')
  process.env.TZ = 'America/New_York'
  assert.equal(formatDate(midnight, 'exact'), '31 Aug 2030, 20:00 GMT-4')
  assert.equal(formatDate(new Date('2030-01-01T06:02:03Z'), 'exact'), '1 Jan 2030, 01:02:03 GMT-5')
})

test('short times use local calendar days over the clock change and New Year', (t) => {
  inBerlin(t)
  const now = new Date('2030-10-27T00:30+02:00')
  assert.equal(shortStart('2030-10-26T21:59Z', now), '26 Oct, 23:59')
  assert.equal(shortStart('2030-10-27T23:59+01:00', now), 'Today 23:59')
  assert.equal(shortStart('2030-10-27T23:01Z', now), 'Tomorrow 00:01')
  assert.equal(shortStart('2030-10-29T08:00Z', now), '29 Oct, 09:00')
  assert.equal(shortStart('2031-01-03T08:10Z', now), '3 Jan 2031, 09:10')
  assert.equal(shortStart('2030-12-31T23:10Z', new Date('2030-12-31T06:00Z')), 'Tomorrow, 1 Jan 2031, 00:10')
})

function inBerlin(t: TestContext) {
  const original = process.env.TZ
  process.env.TZ = 'Europe/Berlin'
  t.after(() => {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  })
}

test('a creation sends the instant of the local time', (t) => {
  inBerlin(t)
  const data = chooseStart({ ...blankContent('A'), title: 'Send' }, summer)
  const intent = createRequest(data, 'A', 'A-1', [], false, 'client', winter)
  assert.ok('request' in intent)
  assert.equal(intent.request.startAt, '2030-07-08T12:15:00.000Z')
  assert.equal(intent.request.clientId, 'client')
})

test('incomplete input cannot create a ticket, remove a start or close the sheet as unchanged', () => {
  const data = blankContent('A')
  assert.deepEqual(createRequest(data, 'A', undefined, [], true, 'client'), { error: incompleteStart })
  for (const original of [null, '2030-07-08T12:15:00.000Z']) {
    const state = { original, initial: startInput(original), live: original, uncertain: false, badInput: true }
    assert.deepEqual(editStart('', state), { error: incompleteStart })
    assert.deepEqual(editStart(startInput(original), state), { error: incompleteStart })
  }
  assert.match(startChange('12030-03-04T08:00').error!, /four digits/)
})

test('after a lost edit answer or a live change, Save can restore the exact original instant', (t) => {
  inBerlin(t)
  const original = '2030-10-27T01:30:18.000Z'
  const value = startInput(original)
  const state = { original, initial: value, live: original, uncertain: false, badInput: false }
  assert.deepEqual(editStart(value, state, winter), {})
  const changed = editStart('2030-10-27T04:30', state, winter)
  assert.equal(changed.startAt, '2030-10-27T03:30:00.000Z')
  const uncertain = needsExactRetry(new TypeError('Lost response'))
  assert.deepEqual(editStart(value, { ...state, uncertain }, winter), { startAt: original })
  for (const live of [changed.startAt, null, '2030-10-27T00:30:18.000Z']) {
    assert.deepEqual(editStart(value, { ...state, live }, winter), { startAt: original })
  }
})

test('an unchanged time keeps its instant when the time zone changes while the sheet is open', (t) => {
  inBerlin(t)
  const original = '2030-07-08T12:15:00.000Z'
  const initial = startInput(original)
  const state = { original, initial, live: original, uncertain: false, badInput: false }
  process.env.TZ = 'America/New_York'
  assert.notEqual(startInput(original), initial)
  assert.deepEqual(editStart(initial, state, winter), {})
  assert.deepEqual(editStart(initial, { ...state, uncertain: true }, winter), { startAt: original })
  assert.deepEqual(editStart(initial, { ...state, live: null }, winter), { startAt: original })
  assert.deepEqual(editStart('2030-07-08T08:15', state, winter), { startAt: original })
})

test('only start time rejections go beside the field', () => {
  const failure = (status: number, message: string) => new Failure(status, { error: { code: 'bad_request', message } })
  assert.ok(isStartError(failure(400, 'The start time is in the past')))
  assert.ok(isStartError(failure(400, '"startAt" must be a date and time with an offset')))
  assert.ok(isStartError(failure(409, 'Only a ticket in Backlog can have a start time.')))
  assert.ok(!isStartError(failure(400, 'Too many tags')))
  assert.ok(!isStartError(failure(409, 'The parent is archived')))
  assert.ok(!isStartError(failure(500, 'Could not save start time')))
  assert.ok(!isStartError(new TypeError('Network interruption')))
})

import { test, type TestContext } from 'node:test'
import { decodeHTMLStrict } from 'entities'
import { h } from 'preact'
import { render } from 'preact-render-to-string'
import assert from 'node:assert/strict'
import {
  STANDING_DEFAULTS,
  type StandingContent,
  type StandingDetail,
  type StandingEnd,
  type StandingRun,
} from '../src/shared/types.ts'
import { api, Failure } from '../web/api.ts'
import { formatDate } from '../web/dates.ts'
import { routePath } from '../web/logic.ts'
import { startInput } from '../web/schedule.ts'
import {
  InstructionSource,
  approve,
  changes,
  diffLines,
  editBody,
  editFields,
  endError,
  hasPastEnd,
  mostOf,
  needsReview,
  outcome,
  readStandingDraft,
  standingState,
  standingReview,
  values,
} from '../web/standing.ts'

const content: StandingContent = {
  ...STANDING_DEFAULTS,
  name: 'Watch changes',
  instructions: 'Read each review.\nCheck the build.\nAsk before you merge.',
  check: { kind: 'script', script: 'echo "news"\n' },
  permissions: ['Read', 'Bash(review list)'],
  workerCommand: ['demo', '--model', '{model}'],
  env: { REGION: 'west' },
  model: 'small',
  end: null,
}

test('the board separates standing tasks and tickets with the same key', () => {
  assert.equal(routePath('/s/s-12'), '/s/S-12')
  assert.equal(routePath('/t/s-12'), '/t/S-12')
})

test('the state says why a worker waits and identifies decisions', () => {
  const base: Parameters<typeof standingState>[0] = {
    state: 'active',
    pausedBy: null,
    pauseReason: null,
    needsApproval: false,
    running: null,
    heldUntil: null,
    waitsFor: null,
    isEnding: false,
  }
  const paused = { ...base, state: 'paused' as const }
  assert.equal(standingState(base), 'Active')
  assert.equal(standingState({ ...base, running: 'check' }), 'Checking')
  assert.equal(standingState({ ...base, running: 'worker' }), 'Worker running')
  assert.equal(standingState({ ...base, heldUntil: '2035-10-10' }), 'Worker paused')
  assert.equal(standingState({ ...base, waitsFor: 'usage_limit' }), 'Usage limit')
  assert.equal(standingState({ ...base, waitsFor: 'daily_limit' }), 'Daily limit')
  const ending = { ...base, isEnding: true }
  assert.equal(standingState(ending), 'Ending')
  assert.equal(standingState({ ...ending, running: 'worker' }), 'Worker running')
  assert.equal(standingState({ ...ending, heldUntil: '2035-10-10' }), 'Worker paused')
  assert.equal(standingState({ ...ending, waitsFor: 'daily_limit' }), 'Daily limit')
  assert.equal(standingState({ ...paused, pausedBy: 'human' }), 'Paused')
  assert.equal(standingState({ ...paused, pausedBy: 'agent' }), 'Paused by agent')
  assert.equal(standingState({ ...base, state: 'ended' }), 'Ended')
  const draft = { ...base, state: 'draft' as const, needsApproval: true }
  const changed = { ...paused, pauseReason: 'change' as const, needsApproval: true }
  const failed = { ...paused, pauseReason: 'failures' as const, pausedBy: 'board' as const }
  assert.deepEqual([draft, changed, failed].map(standingState), ['Draft', 'Changed', 'Paused after failures'])
  assert.deepEqual([base, paused, draft, changed, failed].map(needsReview), [false, false, true, true, true])
})

test('a question that only the log has was not asked', () => {
  const run = { outcome: 'question', questionKey: null } as StandingRun
  assert.equal(outcome(run), 'Question logged')
  assert.equal(outcome({ ...run, questionKey: 'Q-1' }), 'Question asked')
  assert.equal(outcome({ ...run, outcome: 'done' }), 'Done')
})

test('a change shows every field, including argument boundaries and embedded newlines', () => {
  assert.deepEqual(changes(content, structuredClone(content)), [])
  const fields = changes(content, {
    ...content,
    name: 'Check reviews',
    instructions: 'Read each review.\nCheck two builds.\nAsk before you merge.',
    permissions: ['Read'],
    check: { kind: 'script', script: 'echo "news"' },
    intervalMinutes: 5,
    maxStartsPerDay: 6,
    checkLimitMinutes: 7,
    workerLimitMinutes: 8,
    model: 'large',
    env: { REGION: 'east\nOTHER=1' },
    workerCommand: ['demo', '--model {model}'],
  })
  assert.deepEqual(
    fields.map((d) => d.field),
    [
      'Permissions',
      'Name',
      'Instructions',
      'Check script',
      'Check interval',
      'Starts per day',
      'Check time limit',
      'Worker time limit',
      'Model',
      'Worker command',
      'Environment',
    ],
  )
  assert.deepEqual(fields[0].lines, [{ added: false, number: 2, text: 'Bash(review list)' }])
  assert.deepEqual(fields[2].lines, [
    { added: false, number: 2, text: 'Check the build.' },
    { added: true, number: 2, text: 'Check two builds.' },
  ])
  assert.deepEqual(fields[3].lines, [{ added: false, number: 2, text: '' }])
  assert.equal(fields.at(-1)?.lines[1].text, 'REGION="east\\nOTHER=1"')
})

const pulls: StandingContent = {
  ...content,
  check: {
    kind: 'prs',
    repos: ['acme/garden', 'acme/shop'],
    author: '@me',
    events: ['approval', 'closed'],
    withBots: false,
  },
}
const pullLines = [
  'Repository: acme/garden',
  'Repository: acme/shop',
  'Author: @me',
  'Event: approval',
  'Event: closed',
  'Bots: do not count',
]

test('the check for pull requests shows all its fields', () => {
  const shown = values(pulls)
  assert.deepEqual([shown['Check script'], shown['Open pull requests on GitHub']], [[], pullLines])
  const all = values({ ...pulls, check: { kind: 'prs', repos: [], author: null, events: ['checks'], withBots: true } })
  assert.deepEqual(all['Open pull requests on GitHub'], [
    'Repositories: all',
    'Author: All authors',
    'Event: checks',
    'Bots: count',
  ])
  assert.deepEqual(values(content)['Open pull requests on GitHub'], [])
})

test('a change between a script and the check for pull requests shows both completely', () => {
  const lines = (texts: string[], added: boolean) => texts.map((text, i) => ({ added, number: i + 1, text }))
  assert.deepEqual(changes(content, pulls), [
    { field: 'Check script', lines: lines(['echo "news"', ''], false) },
    { field: 'Open pull requests on GitHub', lines: lines(pullLines, true) },
  ])
  assert.deepEqual(changes(pulls, content), [
    { field: 'Check script', lines: lines(['echo "news"', ''], true) },
    { field: 'Open pull requests on GitHub', lines: lines(pullLines, false) },
  ])
  assert.deepEqual(changes(pulls, structuredClone(pulls)), [])
})

test('the comparison names only the repositories and events added or removed', () => {
  const next: StandingContent = {
    ...pulls,
    check: {
      kind: 'prs',
      repos: ['acme/delivery', 'acme/shop'],
      author: '@me',
      events: ['checks', 'closed'],
      withBots: false,
    },
  }
  const [diff] = changes(pulls, next)
  assert.deepEqual(
    diff!.lines.map(({ added, text }) => [added, text]),
    [
      [false, 'Repository: acme/garden'],
      [true, 'Repository: acme/delivery'],
      [false, 'Event: approval'],
      [true, 'Event: checks'],
    ],
  )
})

test('the author login all differs from a check for every author', () => {
  const check = {
    kind: 'prs' as const,
    repos: ['acme/shop'],
    author: 'all',
    events: ['checks' as const],
    withBots: false,
  }
  const [diff] = changes({ ...pulls, check }, { ...pulls, check: { ...check, author: null, withBots: true } })
  assert.deepEqual(
    diff!.lines.map(({ text }) => text),
    ['Author: all', 'Author: All authors', 'Bots: do not count', 'Bots: count'],
  )
})

test('the form restores incomplete pull request choices and sends the edited check', () => {
  const task = { version: 2, content: pulls }
  const draft = editFields(task)
  assert.equal(draft.script, null)
  assert.deepEqual(editBody(draft).check, pulls.check)
  const partial = { ...draft, prs: { repos: '', author: ' ', events: [], withBots: true } }
  const restored = readStandingDraft(JSON.stringify(partial), task)!
  assert.deepEqual(partial, restored)
  assert.equal(editBody(restored).check?.kind, 'prs')
  restored.prs!.repos = ' acme/shop, acme/delivery \n\nacme/checkout'
  restored.prs!.events = ['checks', 'conflict']
  assert.deepEqual(editBody(restored).check, {
    kind: 'prs',
    repos: ['acme/shop', 'acme/delivery', 'acme/checkout'],
    author: null,
    events: ['checks', 'conflict'],
    withBots: true,
  })
  restored.prs!.repos = ''
  restored.prs!.author = ' alex '
  assert.deepEqual(editBody(restored).check, {
    kind: 'prs',
    repos: [],
    author: 'alex',
    events: ['checks', 'conflict'],
    withBots: true,
  })
})

test('old drafts keep their fields and use only a check from the same version', () => {
  for (const source of [pulls, content]) {
    const task = { version: 2, content: source }
    const { prs, ...old } = editFields(task)
    old.name = 'Saved name'
    const restored = readStandingDraft(JSON.stringify(old), task)!
    assert.equal(restored.name, old.name)
    assert.deepEqual(editBody(restored).check, source.check)
    assert.equal(readStandingDraft(JSON.stringify(old), { ...task, version: 3 })?.prs, null)
    assert.equal(readStandingDraft(JSON.stringify({ ...old, prs: { ...prs, events: ['unknown'] } }), task), null)
    assert.equal(
      readStandingDraft(JSON.stringify(old), { ...task, content: source === content ? pulls : content }),
      null,
    )
  }
})

const at = '2035-10-10T08:00:00.000Z'
const withEnd = (end: StandingEnd | null) => ({ version: 2, content: { ...content, end } })

test('the review and the comparison show the end', () => {
  const shown = (end: StandingEnd | null) => values(withEnd(end).content).End
  assert.deepEqual(shown(null), ['None'])
  assert.deepEqual(shown({ kind: 'after', minutes: 1440 }), ['1 d after Start'])
  assert.deepEqual(shown({ kind: 'after', minutes: 90 }), ['90 min after Start'])
  assert.deepEqual(shown({ kind: 'at', at }), [formatDate(new Date(at), 'exact')])
  const next = withEnd({ kind: 'after', minutes: 2160 }).content
  assert.deepEqual(changes(content, next), [
    {
      field: 'End',
      lines: [
        { added: false, number: 1, text: 'None' },
        { added: true, number: 1, text: '36 h after Start' },
      ],
    },
  ])
})

test('the form keeps an end that the user does not change', () => {
  const ends: (StandingEnd | null)[] = [
    null,
    ...[1, 90, 120, 1440, 525_600].map((minutes) => ({ kind: 'after' as const, minutes })),
    { kind: 'at', at },
    // The form shows only minutes in the local time.
    { kind: 'at', at: '2035-10-10T08:00:12.000Z' },
    { kind: 'at', at: '2035-10-28T00:30:00.000Z' },
    { kind: 'at', at: '2035-10-28T01:30:00.000Z' },
    { kind: 'at', at: '2020-10-10T08:00:00.000Z' },
  ]
  for (const end of ends) {
    const task = withEnd(end)
    const draft = readStandingDraft(JSON.stringify(editFields(task)), task)!
    assert.deepEqual(editBody(draft).end, end)
    assert.equal(endError(draft.end!), '')
  }
  const shown = (minutes: number) => {
    const { count, unit } = editFields(withEnd({ kind: 'after', minutes })).end!
    return [count, unit]
  }
  assert.deepEqual([90, 120, 1440].map(shown), [
    ['90', 'min'],
    ['2', 'h'],
    ['1', 'd'],
  ])
})

test('the form sends a changed end and refuses one in the past', () => {
  const draft = editFields(withEnd({ kind: 'at', at }))
  const end = draft.end!
  const bodyOf = (fields: Partial<typeof end>) => editBody({ ...draft, end: { ...end, ...fields } }).end
  assert.equal(bodyOf({ kind: 'none' }), null)
  assert.deepEqual(bodyOf({ kind: 'after', count: '3', unit: 'd' }), { kind: 'after', minutes: 4320 })
  const later = '2036-01-04T10:00:00.000Z'
  assert.deepEqual(bodyOf({ at: startInput(later) }), { kind: 'at', at: later })
  assert.equal(endError({ ...end, at: '2020-01-04T10:00' }), 'The end must be in the future.')
  assert.equal(endError({ ...end, at: '2035-02-30T10:00' }), 'This time does not exist. Check the date and the clock change.')
  assert.equal(endError({ ...end, kind: 'none', at: '2020-01-04T10:00' }), '')
  assert.deepEqual([mostOf('min'), mostOf('h'), mostOf('d')], [525_600, 8760, 365])
})

test('a draft holds the end, and an old one takes it only from the same version', () => {
  const task = withEnd({ kind: 'after', minutes: 60 })
  const { end, ...old } = editFields(task)
  const partial = { ...old, end: { ...end!, kind: 'at' as const, at: '' } }
  assert.deepEqual(readStandingDraft(JSON.stringify(partial), task), partial)
  assert.deepEqual(readStandingDraft(JSON.stringify(old), task)!.end, end)
  const other = readStandingDraft(JSON.stringify(old), { ...task, version: 3 })!
  assert.equal(other.end, null)
  assert.ok(!('end' in editBody(other)))
  for (const wrong of ['none', { ...end, kind: 'soon' }, { ...end, unit: 'w' }, { ...end, count: 1 }, { ...end, stored: {} }])
    assert.equal(readStandingDraft(JSON.stringify({ ...old, end: wrong }), task), null)
})

function restoreZone(t: TestContext): void {
  const { TZ } = process.env
  t.after(() => {
    if (TZ === undefined) delete process.env.TZ
    else process.env.TZ = TZ
  })
}

test('a draft from another time zone shows the time that it sends', (t) => {
  restoreZone(t)
  // The second 01:30 of the night, which its text alone does not tell.
  const exact = '2035-11-04T06:30:00.000Z'
  const task = withEnd({ kind: 'at', at: exact })
  process.env.TZ = 'America/New_York'
  const saved = editFields(task)
  assert.equal(saved.end!.at, '2035-11-04T01:30')
  process.env.TZ = 'Asia/Kolkata'
  const restored = readStandingDraft(JSON.stringify(saved), task)!
  assert.equal(restored.end!.at, '2035-11-04T12:00')
  assert.deepEqual(editBody(restored).end, { kind: 'at', at: exact })
  const hidden = readStandingDraft(JSON.stringify({ ...saved, end: { ...saved.end!, kind: 'none' } }), task)!
  assert.deepEqual([hidden.end!.kind, hidden.end!.at], ['none', '2035-11-04T12:00'])
  process.env.TZ = 'America/New_York'
  assert.deepEqual(readStandingDraft(JSON.stringify(restored), task), saved)
})

test('a changed date of a draft stays as typed in another time zone', (t) => {
  restoreZone(t)
  const task = withEnd({ kind: 'at', at })
  process.env.TZ = 'UTC'
  const saved = editFields(task)
  const typed = { ...saved, end: { ...saved.end!, at: '2035-10-10T13:30' } }
  assert.deepEqual(readStandingDraft(JSON.stringify(typed), task), typed)
  process.env.TZ = 'Asia/Kolkata'
  const restored = readStandingDraft(JSON.stringify(typed), task)!
  assert.equal(restored.end!.at, '2035-10-10T13:30')
  // The old text now means another time.
  const again = { ...restored, end: { ...restored.end!, at: '2035-10-10T08:00' } }
  assert.deepEqual(editBody(again).end, { kind: 'at', at: '2035-10-10T02:30:00.000Z' })
  // In India the typed text was also the one of the stored time.
  process.env.TZ = 'UTC'
  assert.equal(readStandingDraft(JSON.stringify(restored), task)!.end!.at, '2035-10-10T13:30')
})

test('a version whose date has passed cannot start', () => {
  const past = (end: StandingEnd | null) => hasPastEnd(withEnd(end).content, Date.parse(at))
  assert.deepEqual(
    [null, { kind: 'after' as const, minutes: 1 }, { kind: 'at' as const, at }, { kind: 'at' as const, at: '2035-10-10T08:01:00.000Z' }].map(past),
    [false, false, true, false],
  )
})

test('line changes keep their position around duplicate lines and large replacements', () => {
  assert.deepEqual(diffLines(['a', 'b', 'b', 'c'], ['x', 'a', 'b', 'c', 'y']), [
    { added: true, number: 1, text: 'x' },
    { added: false, number: 3, text: 'b' },
    { added: true, number: 5, text: 'y' },
  ])
  const large = diffLines(Array(5000).fill('old'), Array(5000).fill('new'))
  assert.equal(large.length, 10000)
  assert.deepEqual(large[9999], { added: true, number: 5000, text: 'new' })
})

test('draft restores all editable fields and the original base version, even while input is incomplete', () => {
  const draft = editFields({ version: 3, content })
  const partial = { ...draft, intervalMinutes: '', permissions: 'Read\n\n  Bash(review list)\n' }
  assert.deepEqual(readStandingDraft(JSON.stringify(partial)), partial)
  for (const raw of [
    null,
    'null',
    '{',
    '{}',
    JSON.stringify({ ...draft, baseVersion: 0 }),
    JSON.stringify({ ...draft, permissions: [] }),
  ])
    assert.equal(readStandingDraft(raw), null)
  const { workerCommand, env, ...editable } = content
  assert.deepEqual(editBody({ ...partial, intervalMinutes: '15' }), { ...editable, baseVersion: 3 })
  assert.deepEqual(editBody({ ...draft, permissions: '' }).permissions, [])
  assert.ok(!JSON.stringify(draft).includes(workerCommand[0]) && !JSON.stringify(draft).includes(env.REGION))
})

test('approval shows the full instruction source including link definitions and fence metadata', () => {
  const text =
    'Read [notes][x].\n\n[x]: https://example.org/review "Check the title"\n\n~~~sh hidden metadata\nexit 0\n~~~'
  const html = render(h(InstructionSource, { text }))
  assert.equal(decodeHTMLStrict(html), '<p>' + text + '</p>')
  assert.doesNotMatch(render(h(InstructionSource, { text: '<img>' })), /<img>/)
})

const refusal = (message: string) => new Failure(409, { error: { code: 'conflict', message } })

test('start sends the displayed version and keeps it under review on conflict', async (t) => {
  const review = { key: 'S-1', version: 6, content } as StandingDetail
  const post = t.mock.method(api, 'startStanding', async () => {
    throw refusal('S-1 has a newer version. Read it before you start it.')
  })
  assert.deepEqual(await approve(review), { task: review, conflict: true })
  assert.deepEqual(
    post.mock.calls.map((c) => c.arguments),
    [['S-1', 6]],
  )
  post.mock.mockImplementation(async () => {
    throw new Failure(500)
  })
  await assert.rejects(approve(review), Failure)
  // Only a newer version locks the page.
  const text = 'The end of S-1 is in the past. Change it first.'
  post.mock.mockImplementation(async () => {
    throw refusal(text)
  })
  await assert.rejects(approve(review), new Failure(409, { error: { code: 'conflict', message: text } }))
})

test('the page says that it shows the end', async (t) => {
  const fetched = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  await api.startStanding('S-1', 6)
  const [, init] = fetched.mock.calls[0]!.arguments as unknown as [string, RequestInit]
  assert.deepEqual(JSON.parse(init.body as string), { version: 6, showsEnd: true })
})

test('a task that is ending can only end', () => {
  const live = { key: 'S-1', version: 1, state: 'active', isEnding: true, heldUntil: at, content } as StandingDetail
  const review = standingReview(live, { reviewed: live, conflict: false, editor: { key: 'S-1', version: 1 } })
  assert.ok(review.ending && review.canEnd)
  assert.ok(!review.editing && !review.canOpen && !review.canStart && !review.canSave(1) && !review.canTakePause)
  const ended = standingReview({ ...live, state: 'ended', isEnding: false }, { reviewed: live, conflict: false, editor: null })
  assert.ok(ended.ended && !ended.ending && !ended.canEnd)
})

test('only the version under review can start or open an editor', () => {
  const first = { key: 'S-1', version: 1, state: 'draft', content } as StandingDetail
  const second = { ...first, version: 2, content: { ...content, workerCommand: ['different'] } }
  const state = { reviewed: first, conflict: false, editor: null }
  const editor = { key: first.key, version: 1 }
  const initial = standingReview(first, state)
  assert.ok(initial.canStart && initial.canOpen && !initial.canSave(1))
  const live = standingReview(second, state)
  assert.equal(live.task, first)
  assert.ok(live.stale && !live.canStart && !live.canOpen)
  for (const latest of [first, second]) {
    const conflict = standingReview(latest, { ...state, conflict: true })
    assert.equal(conflict.task, first)
    assert.ok(!conflict.canStart && !conflict.canOpen && !conflict.canSave(1))
  }
  const reviewed = standingReview(second, { ...state, reviewed: second })
  assert.equal(reviewed.task, second)
  assert.ok(reviewed.canStart && reviewed.canOpen)

  const editing = standingReview(first, { ...state, editor })
  assert.ok(editing.editing && editing.canSave(1) && !editing.canStart)
  const updated = standingReview(second, { ...state, editor })
  assert.ok(updated.editing && !updated.canSave(1) && !updated.canSave(2))
  const restored = standingReview(second, { ...state, reviewed: second, editor })
  assert.equal(restored.task, second)
  assert.ok(!restored.editing && !restored.canSave(2))
  const staleDraft = standingReview(second, { ...state, reviewed: second, editor: { ...editor, version: 2 } })
  assert.ok(staleDraft.editing && !staleDraft.canSave(1) && staleDraft.canSave(2))
  const ended = standingReview({ ...second, state: 'ended' }, { ...state, editor })
  assert.ok(ended.ended && !ended.canStart && !ended.canOpen && !ended.editing && !ended.canSave(1))
})

test('the user can take over only an agent pause of the approved version', () => {
  const task = {
    key: 'S-1',
    state: 'paused',
    pausedBy: 'agent',
    pauseReason: null,
    version: 2,
    approvedVersion: 2,
  } as StandingDetail
  const canTake = (live: StandingDetail) =>
    standingReview(live, { reviewed: live, editor: null, conflict: false }).canTakePause
  assert.ok(canTake(task))
  assert.ok(!canTake({ ...task, pausedBy: 'human' }))
  assert.ok(!canTake({ ...task, pauseReason: 'failures' }))
  assert.ok(!canTake({ ...task, approvedVersion: 1 }))
})

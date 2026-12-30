import { test } from 'node:test'
import { decodeHTMLStrict } from 'entities'
import { h } from 'preact'
import { render } from 'preact-render-to-string'
import assert from 'node:assert/strict'
import { STANDING_DEFAULTS, type StandingContent, type StandingDetail } from '../src/shared/types.ts'
import { api, Failure } from '../web/api.ts'
import { routePath } from '../web/logic.ts'
import {
  InstructionSource,
  approve,
  changes,
  diffLines,
  editBody,
  editFields,
  needsReview,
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
  }
  const paused = { ...base, state: 'paused' as const }
  assert.equal(standingState(base), 'Active')
  assert.equal(standingState({ ...base, running: 'check' }), 'Checking')
  assert.equal(standingState({ ...base, running: 'worker' }), 'Worker running')
  assert.equal(standingState({ ...base, heldUntil: '2035-10-10' }), 'Worker paused')
  assert.equal(standingState({ ...base, waitsFor: 'usage_limit' }), 'Usage limit')
  assert.equal(standingState({ ...base, waitsFor: 'daily_limit' }), 'Daily limit')
  assert.equal(standingState({ ...paused, pausedBy: 'human' }), 'Paused')
  assert.equal(standingState({ ...paused, pausedBy: 'agent' }), 'Paused by agent')
  assert.equal(standingState({ ...base, state: 'ended' }), 'Ended')
  const draft = { ...base, state: 'draft' as const, needsApproval: true }
  const changed = { ...paused, pauseReason: 'change' as const, needsApproval: true }
  const failed = { ...paused, pauseReason: 'failures' as const, pausedBy: 'board' as const }
  assert.deepEqual([draft, changed, failed].map(standingState), ['Draft', 'Changed', 'Paused after failures'])
  assert.deepEqual([base, paused, draft, changed, failed].map(needsReview), [false, false, true, true, true])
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
    repos: ['acme/shop', 'acme/garden'],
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
  assert.equal(next.check.kind, 'prs')
  next.check.repos = ['acme/garden', 'acme/shop']
  next.check.events = ['approval', 'closed']
  assert.deepEqual(changes(pulls, next), [])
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

test('start sends the displayed version and keeps it under review on conflict', async (t) => {
  const review = { key: 'S-1', version: 6, content } as StandingDetail
  const post = t.mock.method(api, 'startStanding', async () => {
    throw new Failure(409)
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

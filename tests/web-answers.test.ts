import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Question } from '../src/shared/types.ts'
import {
  answerBody,
  blankAnswer,
  enterAction,
  nextQuestion,
  submitAction,
  updateAnswer,
  pruneAnswers,
  questionView,
  type Answers,
} from '../web/answers.ts'

test('drafts stay separate by question, and switching input replaces only that question’s choice', () => {
  let state: Answers = new Map()
  state = updateAnswer(state, 'A', { type: 'select', index: 0 })
  state = updateAnswer(state, 'B', { type: 'write', text: 'Later' })
  assert.deepEqual(answerBody(state.get('A')!), { option: 0 })
  state = updateAnswer(state, 'A', { type: 'write', text: 'Today' })
  assert.deepEqual(answerBody(state.get('A')!), { text: 'Today' })
  assert.deepEqual(answerBody(state.get('B')!), { text: 'Later' })
  state = updateAnswer(state, 'A', { type: 'select', index: 1 })
  assert.deepEqual(answerBody(state.get('A')!), { option: 1 })
  assert.equal(state.get('A')!.text, 'Today')
  state = updateAnswer(state, 'A', { type: 'select', index: null })
  assert.deepEqual(answerBody(state.get('A')!), { text: 'Today' })
})

test('deselecting and empty text cannot send', () => {
  let state: Answers = new Map()
  for (const action of [
    { type: 'select', index: null },
    { type: 'write', text: '  ' },
  ] as const) {
    state = updateAnswer(state, 'A', action)
    assert.equal(answerBody(state.get('A') ?? blankAnswer), null)
    assert.equal(updateAnswer(state, 'A', { type: 'send' }), state)
  }
})

test('a failed answer keeps input for retry, and duplicate sends cannot interrupt a request or receipt', () => {
  for (const input of [
    { type: 'select', index: 0 },
    { type: 'write', text: 'Yes' },
  ] as const) {
    let state = updateAnswer(new Map(), 'A', input)
    const body = answerBody(state.get('A')!)
    state = updateAnswer(state, 'A', { type: 'send' })
    assert.equal(updateAnswer(state, 'A', { type: 'send' }), state)
    assert.equal(updateAnswer(state, 'A', { type: 'clear' }), state)
    assert.equal(updateAnswer(state, 'A', { type: 'write', text: 'No' }), state)
    state = updateAnswer(state, 'A', { type: 'failed', message: 'Offline' })
    assert.equal(state.get('A')!.error, 'Offline')
    assert.deepEqual(answerBody(state.get('A')!), body)
    state = updateAnswer(state, 'A', { type: 'send' })
    assert.equal(state.get('A')!.sending, true)
    state = updateAnswer(state, 'A', { type: 'sent', text: 'Yes' })
    assert.deepEqual(state.get('A'), { ...blankAnswer, receipt: 'Yes' })
    assert.equal(updateAnswer(state, 'A', { type: 'send' }), state)
    state = updateAnswer(state, 'A', { type: 'clear' })
    assert.equal(state.size, 0)
  }
})

test('closing a question keeps its notice and typed text only in the open view', () => {
  const prior = { key: 'A', status: 'open' } as Question
  const draft = { ...blankAnswer, text: 'Save this' }
  for (const [status, message] of [
    ['withdrawn', 'Question withdrawn'],
    ['answered', 'Already answered'],
    [undefined, 'Question deleted'],
  ] as const) {
    const current = status && { ...prior, status }
    const view = questionView(prior, current, draft)
    assert.deepEqual(view?.notice, { message, text: draft.text })
    assert.deepEqual(questionView(view, current), view)
    assert.equal(questionView(undefined, current)?.notice, undefined)
    assert.equal(questionView(prior, current, { ...draft, sending: true }), prior)
    assert.equal(questionView(prior, current, { ...draft, receipt: 'Sent' })?.notice, undefined)
  }
})

test('viewing a question creates no draft, and empty edits leave no entries', () => {
  const q = { key: 'A', status: 'open' } as Question
  assert.equal(questionView(undefined, q), q)
  let state = updateAnswer(new Map(), q.key, { type: 'select', index: 0 })
  state = updateAnswer(state, q.key, { type: 'select', index: null })
  assert.equal(state.size, 0)
  state = updateAnswer(state, q.key, { type: 'write', text: '' })
  assert.equal(state.size, 0)
})

test('refresh prunes closed and missing drafts but never a request, receipt or open draft', () => {
  const draft = { ...blankAnswer, text: 'Save this' }
  const state: Answers = new Map([
    ['open', draft],
    ['withdrawn', draft],
    ['answered', draft],
    ['deleted', draft],
    ['pending', { ...draft, sending: true }],
    ['sent', { ...blankAnswer, receipt: 'Yes' }],
  ])
  const result = pruneAnswers(state, [
    { key: 'open', status: 'open' },
    { key: 'answered', status: 'answered' },
    { key: 'withdrawn', status: 'withdrawn' },
    { key: 'pending', status: 'answered' },
  ])
  assert.deepEqual([...result.keys()], ['open', 'pending', 'sent'])
  assert.equal(state.size, 6)
})

test('an option leaves the text inactive until the user taps or edits the field', () => {
  const text = updateAnswer(new Map(), 'A', { type: 'write', text: 'Later' })
  const selected = updateAnswer(text, 'A', { type: 'select', index: 1 })
  assert.deepEqual(answerBody(selected.get('A')!), { option: 1 })
  for (const action of [
    { type: 'select', index: null },
    { type: 'write', text: 'Later today' },
  ] as const) {
    const active = updateAnswer(selected, 'A', action).get('A')!
    assert.equal(active.selected, null)
    assert.deepEqual(answerBody(active), { text: action.type === 'select' ? 'Later' : 'Later today' })
  }
})

test('a closure notice keeps the local draft while delivery and other fields change', () => {
  const open = { key: 'A', status: 'open' } as Question
  const answered = { ...open, status: 'answered', delivery: { state: 'pending' } } as Question
  const closed = questionView(open, answered, { ...blankAnswer, text: 'My draft' })
  const latest = { ...answered, context: 'Updated', delivery: { state: 'failed' } } as Question
  assert.deepEqual(questionView(closed, latest), {
    ...latest,
    notice: { message: 'Already answered', text: 'My draft' },
  })
})

test('Enter sends, and it stays a normal key for a new line, an input method and a touch keyboard', () => {
  const press = { key: 'Enter', shiftKey: false, repeat: false, isComposing: false, keyCode: 13 }
  for (const [change, touchOnly, action] of [
    [{}, false, 'send'],
    [{ shiftKey: true }, false, 'default'],
    [{ repeat: true }, false, 'ignore'],
    [{ repeat: true, shiftKey: true }, false, 'default'],
    [{ isComposing: true }, false, 'default'],
    [{ keyCode: 229 }, false, 'default'],
    [{ isComposing: true, repeat: true }, false, 'default'],
    [{}, true, 'default'],
    [{ repeat: true }, true, 'default'],
    [{ key: 'a', keyCode: 65 }, false, 'default'],
  ] as const) {
    assert.equal(enterAction({ ...press, ...change }, touchOnly), action, JSON.stringify([change, touchOnly]))
  }
})

test('Enter submits a form only with Command or Control, and never for an input method or a held key', () => {
  const press = {
    key: 'Enter',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
  }
  assert.equal(submitAction(press), 'default')
  assert.equal(submitAction({ ...press, repeat: true }), 'default')
  for (const keys of [{ metaKey: true }, { ctrlKey: true }, { metaKey: true, ctrlKey: true }]) {
    for (const [change, action] of [
      [{}, 'send'],
      [{ shiftKey: true }, 'default'],
      [{ altKey: true }, 'default'],
      [{ repeat: true }, 'ignore'],
      [{ altKey: true, repeat: true }, 'default'],
      [{ isComposing: true }, 'default'],
      [{ keyCode: 229 }, 'default'],
      [{ key: 'a', keyCode: 65 }, 'default'],
    ] as const) {
      assert.equal(submitAction({ ...press, ...keys, ...change }), action, JSON.stringify([keys, change]))
    }
  }
})

test('the next question follows the order at the send, wraps around and is open now', () => {
  const list = (keys: string) => [...keys].map((key) => ({ key }))
  for (const [before, now, key, next] of [
    ['ABC', 'AC', 'B', 'C'],
    ['ABC', 'AB', 'C', 'A'],
    ['A', '', 'A', undefined],
    ['A', 'A', 'A', undefined],
    ['ABCD', 'AD', 'B', 'D'],
    ['ABC', 'NA', 'B', 'A'],
    ['AB', 'NM', 'A', 'N'],
    ['BC', 'CB', 'A', 'B'],
    ['', 'CB', 'A', 'C'],
    ['ABC', 'CAB', 'B', 'C'],
  ] as const) {
    const items = list(now)
    const result = nextQuestion(list(before), items, key)
    assert.equal(result?.key, next, [before, now, key].join(' '))
    assert.ok(!result || items.includes(result))
  }
})

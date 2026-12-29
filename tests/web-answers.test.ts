import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerBody, blankAnswer, updateAnswer, type Answers } from '../web/answers.ts'

test('drafts stay separate by question, and switching input replaces only that question’s choice', () => {
  let state: Answers = new Map()
  state = updateAnswer(state, 'A', { type: 'select', index: 0 })
  state = updateAnswer(state, 'B', { type: 'write', text: 'Later' })
  assert.deepEqual(answerBody(state.get('A')!), { option: 0 })
  state = updateAnswer(state, 'A', { type: 'write', text: 'Today' })
  assert.deepEqual(answerBody(state.get('A')!), { text: 'Today' })
  assert.deepEqual(answerBody(state.get('B')!), { text: 'Later' })
  state = updateAnswer(state, 'A', { type: 'select', index: 1 })
  assert.equal(state.get('A')!.text, '')
  assert.equal(updateAnswer(state, 'A', { type: 'touch' }), state)
})

test('touching, deselecting, and empty text cannot send', () => {
  let state: Answers = new Map()
  for (const action of [{ type: 'touch' }, { type: 'select', index: null }, { type: 'write', text: '  ' }] as const) {
    state = updateAnswer(state, 'A', action)
    assert.equal(answerBody(state.get('A')!), null)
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

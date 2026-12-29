import type { AnswerBody } from '../src/shared/types.ts'

export const blankAnswer = {
  selected: null as number | null,
  text: '',
  sending: false,
  error: '',
  receipt: '',
}
export type Answers = ReadonlyMap<string, typeof blankAnswer>
export type AnswerAction =
  | { type: 'touch' }
  | { type: 'select'; index: number | null }
  | { type: 'write'; text: string }
  | { type: 'send' }
  | { type: 'failed'; message: string }
  | { type: 'sent'; text: string }
  | { type: 'clear' }

export function answerBody(draft: typeof blankAnswer): AnswerBody | null {
  if (draft.sending || draft.receipt) return null
  if (draft.selected !== null) return { option: draft.selected }
  return draft.text.trim() ? { text: draft.text } : null
}

// Transitions that return the same map are no-ops, including a second Send.
export function updateAnswer(answers: Answers, key: string, action: AnswerAction): Answers {
  const prior = answers.get(key) ?? blankAnswer
  if (prior.sending && action.type !== 'failed' && action.type !== 'sent') return answers
  if (prior.receipt && action.type !== 'clear') return answers
  const next = new Map(answers)
  switch (action.type) {
    case 'touch':
      if (answers.has(key)) return answers
      next.set(key, blankAnswer)
      break
    case 'select':
      next.set(key, { ...blankAnswer, selected: action.index })
      break
    case 'write':
      next.set(key, { ...blankAnswer, text: action.text })
      break
    case 'send':
      if (!answerBody(prior)) return answers
      next.set(key, { ...prior, sending: true, error: '' })
      break
    case 'failed':
      if (!prior.sending) return answers
      next.set(key, { ...prior, sending: false, error: action.message })
      break
    case 'sent':
      if (!prior.sending) return answers
      next.set(key, { ...blankAnswer, receipt: action.text })
      break
    case 'clear':
      next.delete(key)
      break
  }
  return next
}

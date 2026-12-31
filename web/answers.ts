import type { AnswerBody, Question } from '../src/shared/types.ts'

export const blankAnswer = {
  selected: null as number | null,
  text: '',
  sending: false,
  error: '',
  receipt: '',
}
export type Answers = ReadonlyMap<string, typeof blankAnswer>
export type AnswerAction =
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

/** Safari ends the composition before this event and sets only the key code. */
export function isComposing(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) {
  return event.isComposing || event.keyCode === 229
}

/** What Enter does in the answer field. Without a mouse or trackpad there is often no Shift+Enter. */
export function enterAction(
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'repeat' | 'isComposing' | 'keyCode'>,
  touchOnly: boolean,
): 'send' | 'ignore' | 'default' {
  if (event.key !== 'Enter' || isComposing(event) || touchOnly || event.shiftKey) return 'default'
  return event.repeat ? 'ignore' : 'send'
}

/** What Enter with Command or Control does in a form with several fields. */
export function submitAction(
  event: Parameters<typeof enterAction>[0] & Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey'>,
): 'send' | 'ignore' | 'default' {
  if ((!event.metaKey && !event.ctrlKey) || event.altKey) return 'default'
  return enterAction(event, false)
}

/** A browser clicks a focused button again and again while Enter is held. */
export function ignoreRepeat(event: KeyboardEvent) {
  if (event.key === 'Enter' && event.repeat) event.preventDefault()
}

/**
 * The open question after `key` in the order that the list had at the send. It wraps around. Questions that are new
 * since then come last.
 */
export function nextQuestion<T extends Pick<Question, 'key'>>(before: T[], now: T[], key: string): T | undefined {
  const index = before.findIndex((q) => q.key === key)
  const open = new Map(now.map((q) => [q.key, q]))
  open.delete(key)
  const next = [...before.slice(index + 1), ...before.slice(0, index + 1), ...now].find((q) => open.has(q.key))
  return next && open.get(next.key)
}

// Transitions that return the same map are no-ops, including a second Send.
export function updateAnswer(answers: Answers, key: string, action: AnswerAction): Answers {
  const prior = answers.get(key) ?? blankAnswer
  if (prior.sending && action.type !== 'failed' && action.type !== 'sent') return answers
  if (prior.receipt && action.type !== 'clear') return answers
  const next = new Map(answers)
  switch (action.type) {
    case 'select':
      if (action.index === null && !prior.text) next.delete(key)
      else next.set(key, { ...blankAnswer, selected: action.index, text: prior.text })
      break
    case 'write':
      if (action.text) next.set(key, { ...blankAnswer, text: action.text })
      else next.delete(key)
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

// A list refresh retires drafts that no longer have an open question.
// In-flight requests and receipts finish on their own schedule.
export function pruneAnswers(answers: Answers, list: Pick<Question, 'key' | 'status'>[]): Answers {
  if (!answers.size) return answers
  const open = new Set(list.filter((q) => q.status === 'open').map((q) => q.key))
  const next = new Map(answers)
  for (const [key, draft] of answers) {
    if (!open.has(key) && !draft.sending && !draft.receipt) next.delete(key)
  }
  return next.size === answers.size ? answers : next
}

export type QuestionView = Question & { notice?: { message: string; text: string } }

// Only a view which was showing this open question gets a closure notice.
// Keep its text local so closing the view also discards the notice.
export function questionView(
  prior: QuestionView | undefined,
  current: Question | undefined,
  draft?: typeof blankAnswer,
): QuestionView | undefined {
  if (!prior || current?.status === 'open') return current
  if (draft?.sending) return prior
  if (draft?.receipt) return current ?? { ...prior, status: 'answered' }
  if (prior.notice) return current ? { ...current, notice: prior.notice } : prior
  if (prior.status !== 'open') return current
  const message = !current
    ? 'Question deleted'
    : current.status === 'withdrawn'
      ? 'Question withdrawn'
      : 'Already answered'
  return { ...(current ?? prior), notice: { message, text: draft?.text ?? '' } }
}

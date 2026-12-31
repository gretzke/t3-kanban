import { ACTIVE_STATUSES } from './t3-agents.ts'
import type { ChatState, Turn } from './t3-db.ts'

/** What to do next about a started ticket that nobody took. Without the database, so that all cases can be tested. */

/** The most messages for one start, whatever their result. Only the user can add one. */
export const MAX_SENDS = 5
const MINUTE_MS = 60_000
/** After the failed turn number 1, 2, 3 and 4. */
const PAUSES_MS = [1, 5, 30, 120].map((minutes) => minutes * MINUTE_MS)
const RESET_DELAY_MS = 5 * MINUTE_MS

/** What is known about the last message of the ticket that arrived. */
export interface StartFacts {
  /** All sends of this start. */
  sends: number
  /** The messages that arrived, so also the number of the turn. */
  arrivals: number
  sentAt: string
  /** 'none' if the chat has no such turn. Null if the T3 database cannot be read. */
  turn: Turn | 'none' | null
  chat: ChatState | null
}

/** After `decided` no message goes out any more. After `late` the user hears of it. */
export type Step = 'wait' | 'send' | 'late' | 'decided' | 'decided-and-late'

export function stepOf(facts: StartFacts, time: Date): Step {
  const step = stepOfTurn(facts)
  if (step !== 'repeat') return step
  if (facts.sends >= MAX_SENDS) return 'late'
  return isPauseOver(facts, time) ? 'send' : 'wait'
}

/** The turn can have changed since the decision to send again. Without the limit, because the user can add a send. */
export function stepBeforeRepeat(facts: StartFacts, time: Date): Exclude<Step, 'late'> {
  const step = stepOfTurn(facts)
  if (step !== 'repeat') return step
  return isPauseOver(facts, time) ? 'send' : 'wait'
}

/** The first condition that is true counts. */
function stepOfTurn({ turn, chat, sends }: StartFacts): 'wait' | 'repeat' | 'decided' | 'decided-and-late' {
  if (turn === null) return 'wait'
  if (turn === 'none') return chat === 'gone' ? 'repeat' : 'wait'
  if (turn.status === 'completed') return sends >= MAX_SENDS ? 'decided-and-late' : 'decided'
  // It is not known who cancelled a turn that never ran.
  if (turn.status === 'cancelled') return turn.hasStarted ? 'decided' : 'decided-and-late'
  if (turn.status === 'rolled_back') return 'decided'
  if (ACTIVE_STATUSES.includes(turn.status)) return 'wait'
  if (turn.status !== 'failed' && turn.status !== 'interrupted') return 'wait'
  if (turn.isStopped) return 'decided'
  return turn.willResume ? 'wait' : 'repeat'
}

function isPauseOver({ turn, sentAt, arrivals }: StartFacts, time: Date): boolean {
  const { endedAt, resetAt } = turn === 'none' || turn === null ? { endedAt: null, resetAt: null } : turn
  const pause = PAUSES_MS[Math.min(arrivals, PAUSES_MS.length) - 1]!
  const next = Math.max(
    Date.parse(endedAt ?? sentAt) + pause,
    resetAt === null ? 0 : Date.parse(resetAt) + RESET_DELAY_MS,
  )
  return time.getTime() >= next
}

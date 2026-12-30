import type { Timing } from './config.ts'
import { ACTIVE_STATUSES, type T3Agent } from './t3-agents.ts'

/** The only definition of an agent that stalled. */

export interface Stall {
  kind: 'start' | 'quiet' | 'lost'
  /** The last activity, or when the background task was gone. With the run it identifies the stall. */
  since: string
}

/** A stall in a message to the orchestrator chat. */
export interface StallRow extends Stall {
  id: number
  message_id: number
  thread_id: string
  run_id: string
  /** The chat that gets the message. */
  chat_id: string
  title: string
  parent_title: string | null
}

/** The watch writes it, and the outbox reads it before a send. */
export interface WatchState {
  /** Time of the last check. NaN before the first one. */
  lastCheck: number
  /** Timers stop while the Mac sleeps, so the time without activity counts from here at the earliest. */
  awakeSince: number
  /** The T3 Code database does not match. */
  isOff: boolean
}

/** Before the first check no agent counts as stalled. */
export const newWatchState = (): WatchState => ({ lastCheck: NaN, awakeSince: Infinity, isOff: false })

/** No check is missing, so the Mac did not sleep since the last one, and the clock did not go back. */
export function isAwake({ lastCheck }: WatchState, time: number, timing: Timing): boolean {
  return time >= lastCheck && time - lastCheck <= 3 * timing.agentCheckMs
}

export function stallOf(agent: T3Agent, time: number, awakeSince: number, timing: Timing): Stall | null {
  const { run, lastActivityAt, lostTasksAt } = agent
  const isLimited = agent.limitResetAt !== null && Date.parse(agent.limitResetAt) > time
  if (run.status === 'waiting' || agent.hasRequest || isLimited) return null
  const quietMs = time - Math.max(Date.parse(lastActivityAt), Date.parse(lostTasksAt ?? lastActivityAt), awakeSince)
  if (lostTasksAt !== null) {
    if (!agent.isRecent || agent.isActiveBelow || quietMs < timing.agentLostMs) return null
    return { kind: 'lost', since: lostTasksAt }
  }
  if (!ACTIVE_STATUSES.includes(run.status)) return null
  const kind = run.status === 'running' ? 'quiet' : 'start'
  return quietMs < longestQuiet(agent, kind, timing) ? null : { kind, since: lastActivityAt }
}

function longestQuiet(agent: T3Agent, kind: 'start' | 'quiet', timing: Timing): number {
  if (agent.isBusyBelow) return timing.agentBusyMs
  if (kind === 'start') return timing.agentStartMs
  return agent.hasOpenWork ? timing.agentBusyMs : timing.agentQuietMs
}

/** The saved stall is still the state of the agent. */
export function isStillStalled(
  stall: StallRow,
  agents: T3Agent[],
  time: number,
  awakeSince: number,
  timing: Timing,
): boolean {
  const agent = agents.find(({ threadId }) => threadId === stall.thread_id)
  if (agent?.run.id !== stall.run_id) return false
  const current = stallOf(agent, time, awakeSince, timing)
  return current?.kind === stall.kind && current.since <= stall.since
}

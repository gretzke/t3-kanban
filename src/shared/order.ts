import { PRIORITIES, type TicketSummary } from './types.ts'

type Ranked = Pick<TicketSummary, 'priority' | 'status' | 'position'>

/** Index in PRIORITIES. In Done the priority does not count. */
export function rankOf({ priority, status }: Pick<Ranked, 'priority' | 'status'>): number {
  return PRIORITIES.indexOf(status === 'done' ? 'medium' : priority)
}

/** The order of a column. The SQL in tickets.ts has the same, and it also counts archived tickets as medium. */
export function compareTickets(a: Ranked, b: Ranked): number {
  return rankOf(a) - rankOf(b) || a.position - b.position
}

import {
  LIMITS,
  type ChangeEvent,
  type BoardState,
  type ArchiveQuery,
  type Project,
  type Question,
  type TicketSummary,
  type Delivery,
  type PushState,
} from '../src/shared/types.ts'

export function openQuestionsByTicket(items: Pick<Question, 'ticketKey' | 'blocking' | 'status'>[]) {
  const result = new Map<string, { count: number; blocking: boolean }>()
  for (const { ticketKey, blocking, status } of items) {
    if (!ticketKey || status !== 'open') continue
    const prior = result.get(ticketKey)
    result.set(ticketKey, { count: (prior?.count ?? 0) + 1, blocking: blocking || !!prior?.blocking })
  }
  return result
}

export function shouldUploadPaste(text: string, files: ArrayLike<{ name: string }>) {
  if (!files.length) return false
  if (!text.trim()) return true
  // Finder also copies file names as plain text, one per line.
  const names = Array.from(files, (file) => file.name).sort()
  const lines = text
    .trim()
    .split(/[\r\n]+/)
    .sort()
  return lines.length === names.length && lines.every((line, i) => line === names[i])
}

export function routePath(path: string, search = '') {
  const page = path.replace(/^\/(t|q|d)\/([^/]+)$/, (_, kind, key) => '/' + kind + '/' + key.toUpperCase())
  return page.startsWith('/d/') ? page + search : page
}

export function currentRequest() {
  let latest = 0
  return () => {
    const id = ++latest
    return () => id === latest
  }
}

export function deliveryIssue(item?: Delivery | null) {
  if (!item) return null
  if (item.state === 'uncertain') return 'Delivery unknown'
  if (item.state === 'failed') return 'Delivery failed'
  if (item.state !== 'pending') return null
  if (item.reason === 'no_orchestrator') return 'No orchestrator'
  if (item.reason === 'thread_input') return 'Waiting for input in T3'
  return item.error ? 'Not delivered' : null
}

/** The key is null if the browser does not tell it. */
export function isStaleSubscription(state: PushState, hash: string, key: string | null) {
  if (!state.subscriptions.some((device) => device.endpointHash === hash)) return true
  return state.available && state.publicKey !== null && key !== null && key !== state.publicKey
}

export function filter(tickets: TicketSummary[], project: string, tag: string) {
  return tickets.filter((t) => (!project || t.projectId === project) && (!tag || t.tags.includes(tag)))
}

export function tagsOf(tickets: TicketSummary[]) {
  return [...new Set(tickets.flatMap((t) => t.tags))].sort((a, b) => a.localeCompare(b))
}

export function groups(tickets: TicketSummary[], grouped: boolean) {
  if (!grouped) return [{ label: '', tickets }]
  const result = tagsOf(tickets).map((label) => ({ label, tickets: filter(tickets, '', label) }))
  const other = tickets.filter((t) => !t.tags.length)
  if (other.length) result.push({ label: 'Untagged', tickets: other })
  return result
}

export function place(column: TicketSummary[], key: string, target: string, after: boolean) {
  const rest = column.filter((t) => t.key !== key)
  const index = rest.findIndex((t) => t.key === target)
  return index === -1 ? null : (rest[index + Number(after)]?.key ?? null)
}

// The move response already contains the new position. Show it while the
// complete board refresh is in flight. A drag can also renumber neighbors.
export function movedBoard(board: BoardState, moved: TicketSummary, before?: string | null): BoardState {
  const prior = board.tickets.find((t) => t.key === moved.key)
  if (!prior) return board
  const tickets = board.tickets.filter((t) => t !== prior)
  const index = tickets.findIndex((t) =>
    before === undefined ? t.status === moved.status && t.position > moved.position : t.key === before,
  )
  tickets.splice(index === -1 ? tickets.length : index, 0, moved)
  if (moved.parent || prior.status === moved.status) return { ...board, tickets }
  const projects = board.projects.map((project) => {
    if (project.id !== moved.projectId) return project
    const counts = { ...project.counts }
    counts[prior.status]--
    counts[moved.status]++
    return { ...project, counts }
  })
  return { ...board, tickets, projects }
}

/** Expects the tickets of the board state. The counts of a project leave out its sub-tickets. */
export function visibleOnBoard(p: Pick<Project, 'hidden' | 'id'>, tickets: Pick<TicketSummary, 'projectId' | 'status'>[]) {
  return !p.hidden || tickets.some((t) => t.projectId === p.id && t.status !== 'done')
}

export function shouldLoadDoc(ticketKey: string | undefined, change?: ChangeEvent) {
  if (!change) return true
  return (
    change.topics.includes('tickets') &&
    (!ticketKey || !change.ticketKeys?.length || change.ticketKeys.includes(ticketKey))
  )
}

// Refresh every visible page with fresh cursors. Restoring a ticket may shift a page boundary.
export async function archivePages(
  fetchPage: (query: ArchiveQuery) => Promise<TicketSummary[]>,
  filters: ArchiveQuery,
  previous: TicketSummary[],
  append: boolean,
  active: () => boolean = () => true,
) {
  const items = append ? [...previous] : []
  let more = false
  do {
    const cursor = items.at(-1)?.key
    const next = await fetchPage(cursor ? { ...filters, before: cursor } : filters)
    items.push(...next)
    more = next.length === LIMITS.archivePage
  } while (active() && more && items.length < previous.length)
  return { items, more }
}

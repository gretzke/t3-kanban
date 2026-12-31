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
  type Notification,
} from '../src/shared/types.ts'
import { compareTickets, rankOf } from '../src/shared/order.ts'

export function openQuestionsByTicket(
  items: Pick<Question, 'ticketKey' | 'blocking' | 'status'>[],
  tickets?: ReadonlyMap<string, TicketSummary>,
) {
  const result = new Map<string, { count: number; blocking: boolean }>()
  for (const { ticketKey, blocking, status } of items) {
    if (!ticketKey || status !== 'open') continue
    const key = tickets?.get(ticketKey)?.parent?.key ?? ticketKey
    const prior = result.get(key)
    result.set(key, { count: (prior?.count ?? 0) + 1, blocking: blocking || !!prior?.blocking })
  }
  return result
}

export function openQuestions(items: Question[]) {
  return items.filter((q) => q.status === 'open').sort((a, b) => Number(b.blocking) - Number(a.blocking))
}

/** The open questions of a ticket in the order of its page, the newest first. */
export function ticketQueue(items: Question[], ticketKey: string) {
  const number = (q: Question) => Number(q.key.split('-').at(-1))
  return items.filter((q) => q.status === 'open' && q.ticketKey === ticketKey).sort((a, b) => number(b) - number(a))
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
  const page = path.replace(/^\/(t|q|d|s)\/([^/]+)$/, (_, kind, key) => '/' + kind + '/' + key.toUpperCase())
  if (page === '/new') {
    const params = new URLSearchParams(search)
    const draft = params.get('draft')
    if (draft) return '/new?draft=' + encodeURIComponent(draft)
    const parent = params.get('parent')
    if (parent) return '/new?parent=' + encodeURIComponent(parent.toUpperCase())
  }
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
  if (item.reason === 'no_dispatcher') return 'Dispatcher lost'
  if (item.reason === 'thread_input') return 'Waiting for input in T3'
  return item.error ? 'Not delivered' : null
}

/** The shown pushes that are no longer unread in the list. An id that a full list does not reach is unknown and stays. */
export function endedPushes<T extends { tag: string }>(shown: T[], list: Pick<Notification, 'id' | 'readAt'>[]): T[] {
  const unread = new Set(list.filter(({ readAt }) => readAt === null).map(({ id }) => id))
  const oldest = list.length < LIMITS.notifications ? 0 : list.at(-1)!.id
  return shown.filter(({ tag }) => {
    const id = /^n(\d+)$/.exec(tag)?.[1]
    return id !== undefined && Number(id) >= oldest && !unread.has(Number(id))
  })
}

/** The key is null if the browser does not tell it. */
export function isStaleSubscription(state: PushState, hash: string, key: string | null) {
  if (!state.subscriptions.some((device) => device.endpointHash === hash)) return true
  return state.available && state.publicKey !== null && key !== null && key !== state.publicKey
}

export function filter(tickets: TicketSummary[], project: string, tag: string) {
  return tickets.filter((t) => (!project || t.projectId === project) && (!tag || t.tags.includes(tag)))
}

function matches(ticket: TicketSummary, query: string) {
  return !query || [ticket.key, ticket.title, ...ticket.tags].some((text) => text.toLowerCase().includes(query))
}

export function sameSubtickets(a: Pick<TicketSummary, 'key'>[], b: Pick<TicketSummary, 'key'>[]) {
  const keys = new Set(a.map((t) => t.key))
  return a.length === b.length && b.every((t) => keys.has(t.key))
}

const NAMED_IN_QUESTION = 10

/** After a change it names the sub-tickets, first those that the user has not confirmed yet. */
export function deleteQuestion(
  key: string,
  subtickets: Pick<TicketSummary, 'key' | 'title'>[],
  confirmed?: Pick<TicketSummary, 'key'>[],
) {
  const count = subtickets.length
  const suffix = count ? ' and ' + count + (count === 1 ? ' sub-ticket' : ' sub-tickets') : ''
  const question = 'Delete ' + key + suffix + '?'
  if (!confirmed || !count) return question
  const known = new Set(confirmed.map((t) => t.key))
  const added = subtickets.filter((t) => !known.has(t.key))
  const others = subtickets.filter((t) => known.has(t.key))
  const named = [...added, ...others.slice(0, Math.max(0, NAMED_IN_QUESTION - added.length))]
  const lines = named.map((t) => t.key + ' ' + t.title)
  if (named.length < count) lines.push('and ' + (count - named.length) + ' more')
  return [...lines, question].join('\n')
}

export function parentChoices(tickets: TicketSummary[], item: TicketSummary, search: string) {
  const query = search.trim().toLowerCase()
  if (item.progress || item.archivedAt) return []
  return tickets.filter(
    (t) =>
      t.projectId === item.projectId &&
      !t.parent &&
      !t.archivedAt &&
      t.key !== item.key &&
      t.key !== item.parent?.key &&
      matches(t, query),
  )
}

// Search the whole family, but keep the parent's position, status and tags on its card.
export function boardRows(tickets: TicketSummary[], questions: Question[], tag: string, search: string, project = '') {
  const query = search.trim().toLowerCase()
  const matching = new Set<string>()
  const parents = new Map<string, string>()
  for (const t of tickets) {
    if (t.parent) parents.set(t.key, t.parent.key)
    if ((!tag || t.tags.includes(tag)) && matches(t, query)) matching.add(t.parent?.key ?? t.key)
  }
  const family = tickets.filter((t) => matching.has(t.parent?.key ?? t.key))
  const matchesQuestion = (q: Question) =>
    (!project || q.projectId === project) &&
    ((!tag && !query) || (!!q.ticketKey && matching.has(parents.get(q.ticketKey) ?? q.ticketKey)))
  const related = questions.filter(matchesQuestion)
  const issues = [...family, ...related].filter((item) => deliveryIssue(item.delivery))
  const problems = new Map<string, Delivery>()
  for (const item of issues) {
    const key = 'ticketKey' in item ? item.ticketKey : item.key
    if (key && parents.has(key)) problems.set(parents.get(key)!, item.delivery!)
  }
  const visible = family
    .filter((t) => !t.parent)
    .map((t) => {
      const issue = problems.get(t.key)
      return issue && !deliveryIssue(t.delivery) ? { ...t, delivery: issue } : t
    })
  return { visible, related, issues, family, matchesQuestion }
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
  const { status } = moved
  const neighbor = tickets.findIndex((t) => t.key === before && rankOf({ ...t, status }) === rankOf(moved))
  // Null means the end of the tickets with the same priority.
  const place = before === null ? { ...moved, position: Infinity } : moved
  const index =
    neighbor === -1 ? tickets.findIndex((t) => t.status === status && compareTickets(t, place) > 0) : neighbor
  tickets.splice(index === -1 ? tickets.length : index, 0, moved)
  const parentKey = moved.parent?.key
  if (parentKey) {
    const delta = Number(moved.status === 'done') - Number(prior.status === 'done')
    const index = tickets.findIndex((t) => t.key === parentKey)
    const parent = tickets[index]
    if (delta && parent?.progress)
      tickets[index] = { ...parent, progress: { ...parent.progress, done: parent.progress.done + delta } }
    return { ...board, tickets }
  }
  if (prior.status === moved.status) return { ...board, tickets }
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
export function visibleOnBoard(
  p: Pick<Project, 'hidden' | 'id'>,
  tickets: Pick<TicketSummary, 'projectId' | 'status'>[],
) {
  return !p.hidden || tickets.some((t) => t.projectId === p.id && t.status !== 'done')
}

/**
 * Keeps the order that an open list had. The projects with a chat still come first, so one that gets or loses its chat
 * changes its group at once. New projects come last in their group, in the order of the server.
 */
export function keepOrder<T extends Pick<Project, 'id' | 'orchestrator'>>(projects: T[], order: string[]): T[] {
  const places = new Map(order.map((id, index) => [id, index]))
  const placeOf = (p: T) => places.get(p.id) ?? order.length
  return [...projects].sort((a, b) => Number(!a.orchestrator) - Number(!b.orchestrator) || placeOf(a) - placeOf(b))
}

/** Where the projects without a chat start, or -1 if one of the two groups is empty. Expects the order of the server. */
export function firstWithoutChat(projects: Pick<Project, 'orchestrator'>[]) {
  const index = projects.findIndex((p) => !p.orchestrator)
  return index > 0 ? index : -1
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

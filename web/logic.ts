import {
  LIMITS,
  type ChangeEvent,
  type BoardState,
  type ArchiveQuery,
  type Project,
  type SubProject,
  type OrchestratorState,
  type Question,
  type ThreadRef,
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

export interface Area {
  projectId: string
  subProjectId?: number
}

/** The address of the overview, a project or a sub-project. */
export function boardPath(project?: Pick<Project, 'prefix'>, part?: Pick<SubProject, 'id' | 'name'>): string {
  if (!project) return '/'
  const path = '/b/' + project.prefix
  if (!part) return path
  const name = part.name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase()
  const slug = name.match(/[\p{L}\p{M}\p{N}]+/gu)?.join('-')
  return path + '/' + part.id + (slug ? '-' + encodeURIComponent(slug) : '')
}

export function isBoard(route: string | undefined): boolean {
  return route === '/' || /^\/b(\/|$)/.test(route ?? '')
}

export function areaAt(route: string, projects: Project[]): Area {
  const [, kind, prefix, segment] = route.split('/')
  if (kind !== 'b' || !prefix) return { projectId: '' }
  const key = prefix.toUpperCase()
  const project = projects.find((p) => p.prefix.toUpperCase() === key)
  if (!project) return { projectId: '' }
  // Only the number identifies the part. A link can have its old name.
  const id = segment?.match(/^(\d+)(?:-|$)/)?.[1]
  const part = partOf(project, Number(id))
  return part ? { projectId: project.id, subProjectId: part.id } : { projectId: project.id }
}

export function partOf(project: Project | undefined, id?: number) {
  return project?.subProjects.find((part) => part.id === id)
}

export function canAddPart({ hidden, subProjects }: Pick<Project, 'hidden' | 'subProjects'>): boolean {
  return !hidden && subProjects.length < LIMITS.subProjects
}

// Show the result of Create while a refresh is in flight. A live event may
// already have supplied a newer name or registered the new chat.
export function withCreatedPart(board: BoardState, id: string, created: SubProject): BoardState {
  const project = board.projects.find((p) => p.id === id)
  if (!project || partOf(project, created.id)) return board
  const subProjects = [...project.subProjects, created].sort((a, b) => a.name.localeCompare(b.name))
  return { ...board, projects: board.projects.map((p) => (p === project ? { ...p, subProjects } : p)) }
}

// A live update can arrive before the launch response. Keep unrelated changes and any newer chat.
export function withProject(board: BoardState, answer: Project, before: Project, id?: number): BoardState {
  const project = board.projects.find((p) => p.id === answer.id)
  if (!project) return board
  const area = (p: Project) => (id === undefined ? p : partOf(p, id))
  const initial = area(before)
  const current = area(project)
  const result = area(answer)
  if (!initial || !current || !result) return board
  if (initial.chatStart !== current.chatStart || initial.orchestrator?.id !== current.orchestrator?.id) return board
  let updated = answer
  if (project !== before) {
    const { chatStart } = result
    updated = id === undefined
      ? { ...project, chatStart }
      : { ...project, subProjects: project.subProjects.map((part) => (part.id === id ? { ...part, chatStart } : part)) }
  }
  return { ...board, projects: board.projects.map((p) => (p === project ? updated : p)) }
}

export function areaName(project: Project, part?: SubProject) {
  return part ? project.label + ' / ' + part.name : project.label
}

// Reopening the registered chat in T3 Code makes a previous failure irrelevant.
export function launchFailed(area?: OrchestratorState) {
  return area?.chatStart === 'failed' && !area.orchestrator
}

export function chatStatus(area: OrchestratorState) {
  if (area.chatStart === 'starting') return 'Launching…'
  if (launchFailed(area)) return 'Launch failed'
  if (area.inactiveOrchestrator?.reason === 'settled') return 'Chat settled'
  if (area.inactiveOrchestrator?.reason === 'gone') return 'Chat archived or deleted'
  return ''
}

export function launchState(area: OrchestratorState, hidden: boolean) {
  const failed = launchFailed(area)
  if (!failed && area.chatStart !== 'starting') return null
  return { text: chatStatus(area), icon: failed ? 'failed' : 'clock', retry: failed && !hidden } as const
}

function registeredChat(area?: OrchestratorState): ThreadRef | null {
  if (area?.orchestrator) return area.orchestrator
  return area?.inactiveOrchestrator?.reason === 'settled' ? area.inactiveOrchestrator : null
}

/** Keep the selected area for the chooser when neither area has a chat. */
export function projectChat(project: Project, part?: SubProject) {
  const own = registeredChat(part)
  if (own) return { chat: own, part }
  const chat = registeredChat(project)
  return { chat, part: chat ? undefined : part }
}

/** The sub-projects with a chat, in the order of the project. */
export function partChats(project: Project) {
  return project.subProjects.flatMap((part) => {
    const chat = registeredChat(part)
    return chat ? [{ chat, part }] : []
  })
}

/**
 * The chat that the button on the board opens. Without one for the selected area or the project, it is the one of a
 * sub-project: of the given tickets if they share it, or the only one. `several` means that the user has to choose.
 */
export function boardChat(project: Project, part?: SubProject, tickets: Pick<TicketSummary, 'subProject'>[] = []) {
  const target = projectChat(project, part)
  if (part || target.chat) return { ...target, several: false }
  const chats = partChats(project)
  const id = tickets[0]?.subProject?.id
  const shared = tickets.every((t) => t.subProject?.id === id) ? chats.find((c) => c.part.id === id) : undefined
  const only = shared ?? (chats.length === 1 ? chats[0] : undefined)
  return { chat: only?.chat ?? null, part: only?.part, several: !only && chats.length > 1 }
}

// The selected area owns the header while it launches, even if another chat can take its tickets.
export function headerChat(project: Project, part?: SubProject) {
  if ((part ?? project).chatStart === 'starting') return { chat: null, part, several: false }
  return boardChat(project, part)
}

/** The chat for the user to talk about the ticket or the question. The thread that claimed or asked only counts without one. */
export function linkedChat(item: TicketSummary | Question, projects: Project[]): ThreadRef | null {
  const project = projects.find((p) => p.id === item.projectId)
  if (!project) return item.thread
  return projectChat(project, partOf(project, item.subProject?.id)).chat ?? item.thread
}

/** A pending message can be waiting for either this chat or the main one. */
export function chatWait(delivery: Delivery | null | undefined, project?: Project, id?: number) {
  if (delivery?.state !== 'pending' || delivery.reason !== 'no_orchestrator' || !project) return null
  const part = partOf(project, id)
  // A new order takes precedence over the old chat. Otherwise the server
  // reports the part's inactive chat before looking at the main chat.
  if (part?.chatStart === 'starting') return 'Launching…'
  if (part?.orchestrator) return null
  if (project.chatStart === 'starting') return 'Launching…'
  const area = part?.inactiveOrchestrator || part?.chatStart === 'failed' ? part : project
  return area.chatStart !== 'failed' && area.inactiveOrchestrator?.reason === 'settled' ? 'Chat settled' : null
}

export function waitingForChat(tickets: TicketSummary[], projectId: string, part?: SubProject) {
  return tickets.filter(
    (t) => t.projectId === projectId && t.subProject?.id === part?.id && t.delivery?.reason === 'no_orchestrator',
  ).length
}

export function filter(tickets: TicketSummary[], project: string, tag: string, part?: SubProject) {
  return tickets.filter(
    (t) =>
      (!project || t.projectId === project) &&
      (!part || t.subProject?.id === part.id) &&
      (!tag || t.tags.includes(tag)),
  )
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
export function boardRows(
  all: TicketSummary[],
  questions: Question[],
  tag: string,
  search: string,
  project = '',
  { part, projects = [] }: { part?: SubProject; projects?: Project[] } = {},
) {
  const tickets = filter(all, project, '', part)
  const query = search.trim().toLowerCase()
  const matching = new Set<string>()
  const parents = new Map<string, string>()
  for (const t of tickets) {
    if (t.parent) parents.set(t.key, t.parent.key)
    if ((!tag || t.tags.includes(tag)) && matches(t, query)) matching.add(t.parent?.key ?? t.key)
  }
  const family = tickets.filter((t) => matching.has(t.parent?.key ?? t.key))
  // Tickets have already been scoped to the part. A question with no ticket follows its author.
  const keys = new Set(tickets.map((t) => t.key))
  function askedBy(q: Question, area: OrchestratorState) {
    const id = q.thread?.id
    return (
      !!id &&
      !q.standing &&
      (id === area.dispatcher?.id || id === area.orchestrator?.id || id === area.inactiveOrchestrator?.id)
    )
  }
  const inPart = (q: Question) => !part || (q.ticketKey ? keys.has(q.ticketKey) : askedBy(q, part))
  const matchesQuestion = (q: Question) =>
    inPart(q) &&
    (!project || q.projectId === project) &&
    ((!tag && !query) || (!!q.ticketKey && matching.has(parents.get(q.ticketKey) ?? q.ticketKey)))
  const related = questions.filter(matchesQuestion)
  function waitOf(item: TicketSummary | Question) {
    if (item.delivery?.reason !== 'no_orchestrator') return null
    const owner = projects.find((p) => p.id === item.projectId)
    if (!('ticketKey' in item)) return chatWait(item.delivery, owner, item.subProject?.id)
    // The ticket scopes the question on the board, but the answer goes to the asker's area.
    const asker = projects.find((p) => askedBy(item, p) || p.subProjects.some((area) => askedBy(item, area))) ?? owner
    return chatWait(item.delivery, asker, asker?.subProjects.find((area) => askedBy(item, area))?.id)
  }
  const issueOf = (item: TicketSummary | Question) => !waitOf(item) && deliveryIssue(item.delivery)
  const issues = [...family, ...related].filter(issueOf)
  const problems = new Map<string, Delivery>()
  for (const item of issues) {
    const key = 'ticketKey' in item ? item.ticketKey : item.key
    if (key && parents.has(key)) problems.set(parents.get(key)!, item.delivery!)
  }
  const visible = family
    .filter((t) => !t.parent)
    .map((t) => {
      const issue = problems.get(t.key)
      return issue && !issueOf(t) ? { ...t, delivery: issue } : t
    })
  // A copied issue was already classified in its own area.
  const cardWait = (item: TicketSummary) => (problems.has(item.key) ? null : waitOf(item))
  return { tickets, visible, related, issues, family, matchesQuestion, cardWait }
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
  const from = prior.subProject?.id
  const to = moved.subProject?.id
  if (prior.status === moved.status && from === to) return { ...board, tickets }
  if (from !== to) {
    for (const [i, child] of tickets.entries()) {
      if (child.parent?.key === moved.key) tickets[i] = { ...child, subProject: moved.subProject }
    }
  }
  const projects = board.projects.map((project) => {
    if (project.id !== moved.projectId) return project
    const counts = { ...project.counts }
    counts[prior.status]--
    counts[moved.status]++
    const subProjects = project.subProjects?.map((part) => {
      if (part.id !== from && part.id !== to) return part
      const counts = { ...part.counts }
      if (part.id === from) counts[prior.status]--
      if (part.id === to) counts[moved.status]++
      return { ...part, counts }
    })
    return { ...project, counts, subProjects }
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

type ChatGroup = Pick<Project, 'orchestrator'> & Partial<Pick<Project, 'subProjects'>>

function hasChat(p: ChatGroup) {
  return !!p.orchestrator || !!p.subProjects?.some((part) => part.orchestrator)
}

/**
 * Keeps the order that an open list had. The projects with a chat still come first, so one that gets or loses its chat
 * changes its group at once. New projects come last in their group, in the order of the server.
 */
export function keepOrder<T extends Pick<Project, 'id'> & ChatGroup>(projects: T[], order: string[]): T[] {
  const places = new Map(order.map((id, index) => [id, index]))
  const placeOf = (p: T) => places.get(p.id) ?? order.length
  return [...projects].sort((a, b) => Number(hasChat(b)) - Number(hasChat(a)) || placeOf(a) - placeOf(b))
}

/** Where the projects without a chat start, or -1 if one of the two groups is empty. Expects the order of the server. */
export function firstWithoutChat(projects: ChatGroup[]) {
  const index = projects.findIndex((p) => !hasChat(p))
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

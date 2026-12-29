import { signal, computed } from '@preact/signals'
import type { BoardState, Doc, ChangeEvent, Question, Notification, TicketDetail, Status } from '../src/shared/types.ts'
import { LIMITS, type ArchiveQuery, type TicketSummary, type Settings } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'
import { resourceRequests } from './requests.ts'
import { currentRequest, routePath, visibleOnBoard } from './logic.ts'

export const path = signal(routePath(location.pathname, location.search))
export const board = signal<BoardState | null>(null)
export const projects = computed(() => board.value?.projects ?? [])
export const boardProjects = computed(() => projects.value.filter(visibleOnBoard))
export const doc = signal<Doc | null>(null)
export const ticket = signal<TicketDetail | null>(null)
export const questions = signal<Question[] | null>(null)
export const question = signal<Question | null>(null)
export const notices = signal<Notification[] | null>(null)
export const project = signal('')
export const tag = signal('')
export const grouped = signal(false)
export const lane = signal<Status>('in_progress')
export const loadError = signal('')
export const offline = signal(false)
export const problem = signal('')
export const chatProject = signal<string | null>(null)
export const settings = signal<Settings | null>(null)
export const archiveQuery = signal<ArchiveQuery>({})
export const archived = signal<{ items: TicketSummary[]; more: boolean } | null>(null)
export const loadingArchive = signal(false)
export const moving = signal<string | null>(null)

export function selectProject(id: string) {
  project.value = id
  tag.value = ''
  if (id) localStorage.setItem('project', id)
}

export function go(url: string, replace = false) {
  if (url === path.value) return
  if (replace) history.replaceState(history.state, '', url)
  else history.pushState({ from: path.value }, '', url)
  navigate()
}
export function back(fallback: string) {
  if (history.state?.from) history.back()
  else go(fallback, true)
}

const requests = resourceRequests((message) => (loadError.value = message))
const beginAction = currentRequest()

function navigate() {
  chatProject.value = null
  doc.value = null
  path.value = routePath(location.pathname, location.search)
  moving.value = null
  problem.value = ''
  beginAction()
  requests.clear()
  beginArchive()
  loadingArchive.value = false
  window.scrollTo(0, 0)
  void refresh()
}

const beginArchive = currentRequest()

export async function loadArchive(append = false) {
  const active = beginArchive()
  const filters = archiveQuery.value
  const previous = archived.value?.items ?? []
  loadingArchive.value = true
  async function pages() {
    // Keep already visible pages in place across restores and live updates.
    const items = append ? [...previous] : []
    let more = false
    do {
      const cursor = items.at(-1)?.key
      const next = await api.archive(cursor ? { ...filters, before: cursor } : filters)
      items.push(...next)
      more = next.length === LIMITS.archivePage
    } while (active() && more && items.length < previous.length)
    return { items, more }
  }
  await requests.load(pages(), archived)
  if (active()) loadingArchive.value = false
}

export function changeArchive(key: string, action: 'restore' | 'archive') {
  return act(async () => {
    const result = await api.archiveTicket(key, action)
    if (ticket.value?.key === key) ticket.value = result
    if (action === 'restore') lane.value = result.status
  })
}

export async function refresh(change?: ChangeEvent) {
  const route = path.value
  const [page, search] = route.split('?')
  const key = encodeURIComponent(page.split('/')[2] ?? '')
  const changed = (type: 'tickets' | 'questions', keys?: string[]) =>
    !change || (change.topics.includes(type) && (!keys || keys.includes(key)))
  const work = [requests.load(api.state(), board)]
  if (
    route.startsWith('/t/') &&
    (ticket.value?.key !== key ||
      changed('tickets', change?.ticketKeys) ||
      changed('questions') ||
      change?.topics.includes('projects'))
  )
    work.push(requests.load(api.ticket(key), ticket))
  if (route === '/archive') {
    if (!change) work.push(requests.load(api.settings(), settings))
    if (changed('tickets') || changed('questions')) work.push(loadArchive())
  }
  if (route.startsWith('/d/') && (!doc.value || changed('tickets'))) {
    work.push(requests.load(api.doc(key, new URLSearchParams(search).get('version')), doc))
  }
  if (route === '/q' && (!questions.value || changed('questions'))) work.push(requests.load(api.questions(), questions))
  if (route.startsWith('/q/') && (question.value?.key !== key || changed('questions', change?.questionKeys)))
    work.push(requests.load(api.question(key), question))
  if (route === '/n' && (!notices.value || !change || change.topics.includes('notifications')))
    work.push(requests.load(api.notifications(), notices))
  await Promise.all(work)
  if (board.value && project.value && !boardProjects.value.some((p) => p.id === project.value)) selectProject('')
}

let channel: EventSource | undefined
let reconnectTimer: number | undefined

function openChannel() {
  window.clearTimeout(reconnectTimer)
  channel?.close()
  const events = api.events()
  channel = events
  events.onopen = () => {
    if (channel !== events) return
    offline.value = false
    void refresh()
  }
  events.onerror = () => {
    if (channel !== events) return
    offline.value = true
    // EventSource retries interrupted streams itself, but a rejected handshake can close it for good.
    if (events.readyState === EventSource.CLOSED) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = window.setTimeout(openChannel, 3000)
    }
  }
  events.addEventListener('change', (event) => {
    if (channel === events) void refresh(JSON.parse(event.data))
  })
}

export function reconnect() {
  if (!channel || offline.value || channel.readyState === EventSource.CLOSED) openChannel()
  void refresh()
}

export function connect() {
  window.addEventListener('popstate', navigate)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) reconnect()
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) reconnect()
  })
  reconnect()
}

export async function act(run: () => Promise<unknown>, done?: () => void) {
  const current = beginAction()
  problem.value = ''
  try {
    await run()
  } catch (error) {
    if (current()) problem.value = (error as Error).message
    return false
  }
  done?.()
  await refresh()
  return true
}

export function move(key: string, status: Status, before?: string | null) {
  void act(
    () => api.move(key, { status, before }),
    () => {
      moving.value = null
      lane.value = status
    },
  )
}
export function remove(kind: 'tickets' | 'questions', key: string) {
  if (!confirm('Delete ' + key + '?')) return
  void act(async () => {
    try {
      await api.remove(kind, key)
    } catch (error) {
      if (!(error instanceof Failure && error.status === 409)) throw error
      if (!confirm(error.message + ' Delete anyway?')) return
      await api.remove(kind, key, true)
    }
    go(kind === 'tickets' ? '/' : '/q', true)
  })
}

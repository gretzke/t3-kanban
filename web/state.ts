import { batch, signal, computed, effect } from '@preact/signals'
import type { BoardState, StandingDetail, Doc, ChangeEvent, Question, Notification, TicketDetail, Status } from '../src/shared/types.ts'
import type { ArchiveQuery, Draft, TicketSummary } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'
import { prepareGallery } from './media-size.ts'
import { pruneAnswers, type Answers } from './answers.ts'
import { settingsStore } from './settings.ts'
import { resourceRequests } from './requests.ts'
import {
  type Area,
  partOf,
  archivePages,
  boardRows,
  currentRequest,
  deleteQuestion,
  filter,
  movedBoard,
  routePath,
  sameSubtickets,
  shouldLoadDoc,
  visibleOnBoard,
} from './logic.ts'

export const now = signal(Date.now())
export const path = signal(routePath(location.pathname, location.search))
export const board = signal<BoardState | null>(null)
export const ticketsByKey = computed(() => new Map(board.value?.tickets.map((t) => [t.key, t])))
export const projects = computed(() => board.value?.projects ?? [])
export const boardProjects = computed(() => projects.value.filter((p) => visibleOnBoard(p, board.value!.tickets)))
export const doc = signal<Doc | null>(null)
export const standing = signal<StandingDetail | null>(null)
export const ticket = signal<TicketDetail | null>(null)
export const answerDrafts = signal<Answers>(new Map())
/** Drafts of new tickets. Null outside the form for a new ticket. */
export const drafts = signal<Draft[] | null>(null)
export const questions = signal<Question[] | null>(null)
export const question = signal<Question | { key: string; missing: true } | null>(null)
export const notices = signal<Notification[] | null>(null)
const selection = signal<Area>({ projectId: '' })
export const project = computed(() => selection.value.projectId)
export const selectedProject = computed(() => projects.value.find((p) => p.id === project.value))
export const subProject = computed(() => partOf(selectedProject.value, selection.value.subProjectId))
export const tag = signal('')
export const boardSearch = signal('')
/** What the board shows with its project, tag and search. */
export const boardContent = computed(() => {
  const shown = new Set(boardProjects.value.map((p) => p.id))
  const inProjects = board.value?.tickets.filter((t) => shown.has(t.projectId)) ?? []
  const tickets = filter(inProjects, project.value, '', subProject.value)
  return { tickets, ...boardRows(tickets, questions.value ?? [], tag.value, boardSearch.value, project.value, subProject.value, projects.value) }
})
export const lastMove = signal<string | null>(null)
export const grouped = signal(false)
export const loadError = signal('')
export const offline = signal(false)
/** Counts how often the live channel opened. */
export const connections = signal(0)
export const problem = signal('')
export const chatProject = signal<(Area & { form?: 'new' | 'edit' }) | null>(null)
export const preferences = settingsStore(api.saveSettings, refresh)
export const archiveQuery = signal<ArchiveQuery & { subProjectId?: string }>({})
export const archived = signal<{ items: TicketSummary[]; more: boolean } | null>(null)
export const loadingArchive = signal(false)
export const moving = signal<{ key: string; held?: boolean } | null>(null)

function onBoard(key: string) {
  return board.value?.tickets.some((t) => t.key === key)
}

// A live update can archive or delete the ticket while the move sheet is open.
effect(() => {
  const key = moving.value?.key
  if (key && board.value && !onBoard(key)) moving.value = null
})

// Resolve names and availability against the newest snapshot, including while a sheet is open.
effect(() => {
  if (!board.value) return
  const current = selection.value
  if (current.subProjectId && !subProject.value) setBoardView(current.projectId)
  const sheet = chatProject.value
  if (sheet) {
    const p = projects.value.find((p) => p.id === sheet.projectId)
    if (!p || (sheet.subProjectId && !partOf(p, sheet.subProjectId))) chatProject.value = null
  }
})

export function setBoardView(projectId: string, subProjectId?: number) {
  batch(() => {
    selection.value = { projectId, subProjectId }
    tag.value = ''
  })
}

export function selectProject(id: string, subProjectId?: number) {
  setBoardView(id, subProjectId)
  if (!id) return
  rememberProject(id)
  // Only the order of the projects depends on it, so a failure does not matter.
  api.opened(id).catch(() => {})
}

export function rememberProject(id: string) {
  try {
    localStorage.setItem('project', id)
  } catch {
    /* A full or blocked storage must not stop the choice. */
  }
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
export const archiveError = signal('')
const archiveRequests = resourceRequests((message) => (archiveError.value = message))
const beginAction = currentRequest()

function navigate() {
  if (!chatProject.value?.form) chatProject.value = null
  doc.value = null
  standing.value = null
  path.value = routePath(location.pathname, location.search)
  moving.value = null
  problem.value = ''
  beginAction()
  requests.clear()
  archiveRequests.clear()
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
  await archiveRequests.load(archivePages(api.archive, filters, previous, append, active), archived)
  if (active()) loadingArchive.value = false
}

export function changeArchive(key: string, action: 'restore' | 'archive') {
  return act(async () => {
    const result = await api.archiveTicket(key, action)
    if (ticket.value?.key === key) ticket.value = result
  })
}

function loadQuestions() {
  return requests.load(api.questions(), questions, (list) => {
    answerDrafts.value = pruneAnswers(answerDrafts.peek(), list)
  })
}

export async function refresh(change?: ChangeEvent) {
  const route = path.value
  const [page, search] = route.split('?')
  const key = encodeURIComponent(page.split('/')[2] ?? '')
  const changed = (type: 'tickets' | 'questions' | 'standing', keys?: string[]) =>
    !change || (change.topics.includes(type) && (!keys || keys.includes(key)))
  const work: Promise<void>[] = []
  if (route.startsWith('/new') && (!change || change.topics.includes('drafts')))
    work.push(requests.load(api.drafts(), drafts))
  if (change?.topics.every((topic) => topic === 'drafts')) {
    await Promise.all(work)
    return
  }
  work.push(requests.load(api.state(), board))
  if (
    route.startsWith('/t/') &&
    (ticket.value?.key !== key ||
      changed('tickets', change?.ticketKeys) ||
      changed('questions') ||
      change?.topics.includes('projects'))
  )
    work.push(
      requests.load(api.ticket(key).then(prepareGallery), ticket, (detail) => {
        // The child summaries omit answer delivery. Load one list for the entire parent.
        if (detail.subtickets.length) void loadQuestions()
      }),
    )
  if (route.startsWith('/s/') && (standing.value?.key !== key || changed('standing', change?.standingKeys)))
    work.push(requests.load(api.standing(key), standing))
  if ((route === '/' || route === '/archive') && (!change || change.topics.includes('settings')))
    work.push(requests.load(api.settings(), preferences.settings, undefined, { clearOn404: false }))
  if (route === '/archive' && (changed('tickets') || changed('questions'))) work.push(loadArchive())
  if (route.startsWith('/d/') && shouldLoadDoc(doc.value?.ticketKey, change)) {
    work.push(requests.load(api.doc(key, new URLSearchParams(search).get('version')), doc))
  }
  if ((route === '/' || route.startsWith('/q')) && (!questions.value || changed('questions'))) work.push(loadQuestions())
  if (route.startsWith('/q/') && (question.value?.key !== key || changed('questions', change?.questionKeys))) {
    const detail = api
      .question(key)
      .then(prepareGallery)
      .catch((error) => {
        // The question page handles deletion in place, without a second Retry alert.
        if (error instanceof Failure && error.status === 404) return { key, missing: true as const }
        throw error
      })
    work.push(requests.load(detail, question))
  }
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
    connections.value++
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
  window.setInterval(() => (now.value = Date.now()), 60000)
  window.addEventListener('popstate', navigate)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      now.value = Date.now()
      reconnect()
    }
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) reconnect()
  })
  reconnect()
}

export async function act(
  run: () => Promise<unknown>,
  done?: () => void,
  onError?: (error: Error) => void,
) {
  const current = beginAction()
  problem.value = ''
  try {
    await run()
  } catch (error) {
    if (onError) onError(error as Error)
    else if (current()) problem.value = (error as Error).message
    return false
  }
  done?.()
  await refresh()
  return true
}

export function move(key: string, status: Status, before?: string | null) {
  const initial = board.value
  const parent = ticket.value
  if (initial && !onBoard(key)) return
  return act(async () => {
    const result = await api.move(key, { status, before })
    // Never overwrite a newer board received over the event stream.
    if (initial && board.value === initial) {
      board.value = movedBoard(initial, result, before)
    }
    if (parent && parent === ticket.value && result.parent?.key === parent.key && parent.progress) {
      const subtickets = parent.subtickets.map((t) => (t.key === key ? result : t))
      ticket.value = {
        ...parent,
        subtickets,
        progress: { total: subtickets.length, done: subtickets.filter((t) => t.status === 'done').length },
      }
    }
    if (moving.value?.key === key) moving.value = null
    if (path.value === '/') lastMove.value = key
  })
}

export function removeQuestion(key: string) {
  if (!confirm('Delete ' + key + '?')) return
  void act(async () => {
    try {
      await api.remove('questions', key)
    } catch (error) {
      if (!(error instanceof Failure && error.status === 409)) throw error
      if (!confirm(error.reason + '. Delete anyway?')) return
      await api.remove('questions', key, { force: true })
    }
    go('/q', true)
  })
}

export function removeTicket(item: TicketDetail) {
  const { key } = item
  const page = '/t/' + key
  void act(async () => {
    let latest = item
    let force = false
    let question = deleteQuestion(key, latest.subtickets)
    while (path.value === page) {
      if (!confirm(question)) return
      const confirmed = latest.subtickets
      try {
        await api.remove('tickets', key, { force, subtickets: confirmed.map((t) => t.key) })
        break
      } catch (error) {
        if (!(error instanceof Failure && error.status === 409)) throw error
        latest = await api.ticket(key)
        if (path.value !== page) return
        if (!sameSubtickets(confirmed, latest.subtickets)) {
          ticket.value = latest
          force = false
          question = deleteQuestion(key, latest.subtickets, confirmed)
        } else {
          if (force) throw new Error(error.reason)
          force = true
          question = error.reason + '. Delete anyway?'
        }
      }
    }
    if (path.value !== page) return
    const destination = latest.parent ? '/t/' + latest.parent.key : '/'
    if (latest.parent && history.state?.from === destination) {
      // Wait for navigation before act() refreshes the current page.
      await new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true })
        history.back()
      })
    } else go(destination, true)
  })
}

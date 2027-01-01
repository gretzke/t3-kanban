import { batch, signal, computed, effect } from '@preact/signals'
import type { BoardState, StandingDetail, Doc, ChangeEvent, Question, Notification, TicketDetail, Status } from '../src/shared/types.ts'
import type { ArchiveQuery, Draft, TicketSummary } from '../src/shared/types.ts'
import { api, Failure, Unreachable, UNREACHABLE } from './api.ts'
import { prepareGallery } from './media-size.ts'
import { pruneAnswers, type Answers } from './answers.ts'
import { settingsStore } from './settings.ts'
import { resourceRequests } from './requests.ts'
import { liveChannel } from './channel.ts'
import { isHomeScreenApp } from './device.ts'
import {
  type Area,
  areaAt,
  boardPath,
  isBoard,
  partOf,
  archivePages,
  boardRows,
  currentRequest,
  deleteQuestion,
  movedBoard,
  routePath,
  sameSubtickets,
  shouldLoadDoc,
  visibleOnBoard,
} from './logic.ts'

function initialPath() {
  const route = routePath(location.pathname, location.search)
  if (route !== '/' || !isHomeScreenApp()) return route
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  // iOS may report a reload when reopening the app. Only history traversal must keep the overview.
  if (navigation?.type === 'back_forward') return route
  try {
    const last = localStorage.getItem('last-board')
    if (last?.startsWith('/b/')) {
      history.replaceState(history.state, '', last)
      return last
    }
  } catch {
    // Storage can be blocked.
  }
  return route
}

function boardForPage(route: string, fallback: string) {
  if (isBoard(route)) return route
  const from: string = history.state?.from ?? ''
  return isBoard(from) ? from : fallback
}

export const now = signal(Date.now())
export const path = signal(initialPath())
export const boardRoute = signal(boardForPage(path.value, '/'))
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
const selection = computed(() => areaAt(boardRoute.value, boardProjects.value))
export const project = computed(() => selection.value.projectId)
export const selectedProject = computed(() => projects.value.find((p) => p.id === project.value))
export const subProject = computed(() => partOf(selectedProject.value, selection.value.subProjectId))
export const tag = signal('')
export const boardSearch = signal('')
/** What the board shows with its project, tag and search. */
export const boardContent = computed(() => {
  const shown = new Set(boardProjects.value.map((p) => p.id))
  const inProjects = board.value?.tickets.filter((t) => shown.has(t.projectId)) ?? []
  return boardRows(inProjects, questions.value ?? [], tag.value, boardSearch.value, project.value, {
    part: subProject.value,
    projects: projects.value,
  })
})
export const lastMove = signal<string | null>(null)
export const grouped = signal(false)
/** A request got no answer, and no full load was good since then. */
const unreachable = signal(false)
export const problem = signal('')
export const focusChat = signal(false)
export const projectSheet = signal<(Area & { form?: 'new' | 'edit'; chats?: true }) | null>(null)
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

// A rename or a removal changes the address without navigating away from the current page.
effect(() => {
  if (!board.value) return
  const route = boardPath(selectedProject.value, subProject.value)
  const current = boardRoute.value
  if (route !== current) {
    if (route.split('/').length < current.split('/').length) focusChat.value = false
    if (isBoard(path.value)) {
      history.replaceState(history.state, '', route)
      path.value = route
    }
    boardRoute.value = route
  }
  if (isBoard(path.value) && isHomeScreenApp()) store('last-board', route)
})

let previousArea: Area = { projectId: '' }
effect(() => {
  if (!board.value) return
  const area = selection.value
  if (previousArea.projectId !== area.projectId || previousArea.subProjectId !== area.subProjectId) tag.value = ''
  previousArea = area
})

effect(() => {
  if (!board.value) return
  const sheet = projectSheet.value
  if (sheet) {
    const p = projects.value.find((p) => p.id === sheet.projectId)
    if (!p || (sheet.subProjectId && !partOf(p, sheet.subProjectId))) projectSheet.value = null
  }
})

export function boardOf(item: { projectId: string; subProject?: { id: number } | null }) {
  const project = boardProjects.value.find((p) => p.id === item.projectId)
  return boardPath(project, partOf(project, item.subProject?.id))
}

export function selectProject(id: string, subProjectId?: number) {
  tag.value = ''
  focusChat.value = false
  const project = projects.value.find((p) => p.id === id)
  const route = boardPath(project, partOf(project, subProjectId))
  if (path.value === route) window.scrollTo(0, 0)
  else go(route)
  if (!project) return
  rememberProject(id)
  // Only the order of the projects depends on it, so a failure does not matter.
  api.opened(id).catch(() => {})
}

export function openArea(projectId: string, subProjectId?: number) {
  batch(() => {
    projectSheet.value = null
    boardSearch.value = ''
    const before = path.value
    selectProject(projectId, subProjectId)
    if (path.value === before) void refresh()
    focusChat.value = true
  })
}

export function rememberProject(id: string) {
  store('project', id)
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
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

const requests = resourceRequests(noAnswer)
export const loadError = requests.message
export const archiveError = computed(() => requests.errors.value.get(archived) ?? '')
const live = liveChannel({
  connect: api.events,
  load: () => refresh(),
  recovered: reloadBrokenImages,
  changed: (data) => void refresh(JSON.parse(data)),
})
export const { offline, connections } = live
/** The one message of the page. `unreachable` keeps it steady while a navigation clears the errors. */
export const message = computed(
  () => problem.value || preferences.alert.value || loadError.value || (unreachable.value ? UNREACHABLE : ''),
)
/** The live connection is lost, and nothing else says so. */
export const interrupted = computed(() => offline.value && !message.value)
const beginAction = currentRequest()
const beginFullLoad = currentRequest()

function navigate() {
  focusChat.value = false
  if (!projectSheet.value?.form) projectSheet.value = null
  doc.value = null
  standing.value = null
  batch(() => {
    const route = routePath(location.pathname, location.search)
    path.value = route
    boardRoute.value = boardForPage(route, boardRoute.value)
  })
  moving.value = null
  problem.value = ''
  beginAction()
  requests.clear()
  beginArchive()
  loadingArchive.value = false
  window.scrollTo(0, 0)
  if (offline.value) live.resume()
  void refresh()
}

const beginArchive = currentRequest()

export async function loadArchive(append = false) {
  const active = beginArchive()
  const filters = archiveQuery.value
  const previous = archived.value?.items ?? []
  loadingArchive.value = true
  await requests.load(archivePages(api.archive, filters, previous, append, active), archived)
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
  const isCurrent = change ? undefined : beginFullLoad()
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
  ) {
    let parts: Promise<void> | undefined
    const detail = requests.load(api.ticket(key).then(prepareGallery), ticket, (detail) => {
      // The child summaries omit answer delivery. Load one list for the entire parent.
      if (detail.subtickets.length) parts = loadQuestions()
    })
    work.push(detail.then(() => parts))
  }
  if (route.startsWith('/s/') && (standing.value?.key !== key || changed('standing', change?.standingKeys)))
    work.push(requests.load(api.standing(key), standing))
  if ((isBoard(route) || route === '/archive') && (!change || change.topics.includes('settings')))
    work.push(requests.load(api.settings(), preferences.settings, undefined, { clearOn404: false }))
  if (route === '/archive' && (changed('tickets') || changed('questions'))) work.push(loadArchive())
  if (route.startsWith('/d/') && shouldLoadDoc(doc.value?.ticketKey, change)) {
    work.push(requests.load(api.doc(key, new URLSearchParams(search).get('version')), doc))
  }
  if ((isBoard(route) || route.startsWith('/q')) && (!questions.value || changed('questions'))) work.push(loadQuestions())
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
  if (isCurrent?.()) {
    // In one step, so that "Reconnecting…" does not show in between.
    batch(() => {
      unreachable.value = false
      live.loaded()
    })
  }
}

function noAnswer() {
  // A load with a lost request is not good.
  beginFullLoad()
  unreachable.value = true
  live.lost()
}

/** A browser does not load an image again that failed while the server was not reachable. */
function reloadBrokenImages() {
  for (const img of document.images) if (img.complete && !img.naturalWidth && img.src) img.src = img.src
}

export function reconnect() {
  live.resume()
  void refresh()
}

export function connect() {
  window.setInterval(() => (now.value = Date.now()), 60000)
  window.addEventListener('popstate', navigate)
  window.addEventListener('online', reconnect)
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
    if (onError) {
      onError(error as Error)
      // A form that is gone shows its error here.
      if (problem.value === UNREACHABLE) {
        batch(() => {
          problem.value = ''
          noAnswer()
        })
      }
    } else if (current()) {
      if (error instanceof Unreachable) noAnswer()
      else problem.value = (error as Error).message
    }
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
    if (isBoard(path.value)) lastMove.value = key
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
    const from = history.state?.from
    const destination = latest.parent ? '/t/' + latest.parent.key : isBoard(from) ? from : boardOf(latest)
    if (from === destination) {
      // Wait for navigation before act() refreshes the current page.
      await new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true })
        history.back()
      })
    } else go(destination, true)
    if (ticket.value?.key === key) ticket.value = null
  })
}

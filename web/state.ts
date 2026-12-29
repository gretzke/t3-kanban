import { signal, computed } from '@preact/signals'
import type { BoardState, ChangeEvent, Question, Notification, TicketDetail, Status } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'

import { currentRequest, routePath } from './logic.ts'

export const path = signal(routePath(location.pathname))
export const board = signal<BoardState | null>(null)
export const projects = computed(() => board.value?.projects ?? [])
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

function navigate() {
  chatProject.value = null
  path.value = routePath(location.pathname)
  moving.value = null
  problem.value = ''
  loadError.value = ''
  window.scrollTo(0, 0)
  void refresh()
}

// Resources may refresh independently, but the error banner belongs to the newest refresh.
const latest = new WeakMap<object, Promise<unknown>>()
const beginRefresh = currentRequest()
export async function refresh(change?: ChangeEvent) {
  const current = beginRefresh()
  const route = path.value
  const key = encodeURIComponent(route.split('/')[2] ?? '')
  const changed = (type: 'tickets' | 'questions', keys?: string[]) =>
    !change || (change.topics.includes(type) && (!keys || keys.includes(key)))
  const work: Promise<unknown>[] = []
  function load<T>(get: Promise<T>, dest: { value: T | null }) {
    latest.set(dest, get)
    work.push(
      get.then(
        (data) => {
          if (latest.get(dest) === get) dest.value = data
        },
        (error) => {
          if (latest.get(dest) === get) throw error
        },
      ),
    )
  }
  load(api.state(), board)
  if (
    route.startsWith('/t/') &&
    (ticket.value?.key !== key ||
      changed('tickets', change?.ticketKeys) ||
      changed('questions') ||
      change?.topics.includes('projects'))
  )
    load(api.ticket(key), ticket)
  if (route === '/q' && (!questions.value || changed('questions'))) load(api.questions(), questions)
  if (route.startsWith('/q/') && (question.value?.key !== key || changed('questions', change?.questionKeys)))
    load(api.question(key), question)
  if (route === '/n' && (!notices.value || !change || change.topics.includes('notifications')))
    load(api.notifications(), notices)
  try {
    await Promise.all(work)
    if (current() && route === path.value) loadError.value = ''
  } catch (error) {
    if (current() && route === path.value) {
      if (error instanceof Failure && error.status === 404) {
        if (route.startsWith('/t/')) ticket.value = null
        if (route.startsWith('/q/')) question.value = null
      }
      loadError.value = (error as Error).message
    }
  }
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
  const route = path.value
  problem.value = ''
  try {
    await run()
  } catch (error) {
    if (route === path.value) problem.value = (error as Error).message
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

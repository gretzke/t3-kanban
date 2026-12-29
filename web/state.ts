import { signal, computed } from '@preact/signals'
import type { BoardState, ChangeEvent, Question, Notification, TicketDetail, Status } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'

export const path = signal(location.pathname)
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
  path.value = location.pathname
  moving.value = null
  problem.value = ''
  loadError.value = ''
  window.scrollTo(0, 0)
  void refresh()
}

const latest = new WeakMap<object, Promise<unknown>>()
export async function refresh(change?: ChangeEvent) {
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
    if (route === path.value) loadError.value = ''
  } catch (error) {
    if (route === path.value) {
      if (error instanceof Failure && error.status === 404) {
        if (route.startsWith('/t/')) ticket.value = null
        if (route.startsWith('/q/')) question.value = null
      }
      loadError.value = (error as Error).message
    }
  }
}

export function connect() {
  window.addEventListener('popstate', navigate)
  const events = api.events()
  events.onopen = () => {
    if (offline.value) void refresh()
    offline.value = false
  }
  events.onerror = () => {
    offline.value = true
  }
  events.addEventListener('change', (event) => void refresh(JSON.parse(event.data)))
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh()
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) void refresh()
  })
  void refresh()
}

export async function act(run: () => Promise<unknown>, done?: () => void) {
  problem.value = ''
  try {
    await run()
    done?.()
    await refresh()
  } catch (error) {
    problem.value = (error as Error).message
  }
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

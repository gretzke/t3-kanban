import { effect, signal, untracked, type Signal } from '@preact/signals'
import type { Draft, DraftContent, Media, TicketDetail } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'
import { createDraftSync, isLost, NoticeShown, type DraftSync, type DraftView } from './draft-sync.ts'
import { blankContent } from './forms.ts'
import { currentRequest } from './logic.ts'
import { act, connections, drafts, go, path, problem } from './state.ts'

const REOPEN_MS = 3000

/** What the form for a new ticket edits now. */
export interface DraftSession {
  key: number
  route: string
  sync: DraftSync
  notice: Signal<string>
  /** Set by the form while it is on the page. */
  show?: ((content: DraftContent, files: Media[]) => void) | undefined
}

/** Null outside the form, and while a draft loads. */
export const session = signal<DraftSession | null>(null)

const page = createDraftSync({
  api,
  storage: localStorage,
  lock: navigator.locks && lock,
  later: (run, ms) => {
    const timer = window.setTimeout(run, ms)
    return () => window.clearTimeout(timer)
  },
  now: Date.now,
  id: () => crypto.randomUUID(),
})
const beginOpen = currentRequest()
let count = 0
/** The entry of the present address goes to its form, not to the recovery. */
let opening: Promise<void> = Promise.resolve()
let firstTitle: { projectId: string; title: string } | undefined

function lock(name: string, waitMs: number) {
  const options = waitMs ? { signal: AbortSignal.timeout(waitMs) } : { ifAvailable: true }
  return new Promise<(() => void) | null>((resolve) => {
    navigator.locks
      .request(name, options, (held) => (held ? new Promise<void>((free) => resolve(free)) : resolve(null)))
      .catch(() => resolve(null))
  })
}

function newSession(route: string, notice = '') {
  const next = { key: ++count, route, notice: signal(notice) } as DraftSession
  const view: DraftView = {
    show: (content, files) => next.show?.(content, files),
    moved: (id) => {
      const { parentKey } = next.sync.content
      const parent = parentKey === null ? '' : '?parent=' + encodeURIComponent(parentKey)
      setRoute(next, id ? '/new?draft=' + id : '/new' + parent)
    },
    notice: (text) => (next.notice.value = text),
    problem: (text) => (problem.value = text),
  }
  return { next, view }
}

/** Without a navigation, so that the form keeps its focus, its selection and its place. */
function setRoute(target: DraftSession, route: string) {
  target.route = route
  history.replaceState(history.state, '', route)
  path.value = route
}

function startBlank(route: string, parentKey: string | null, notice?: string) {
  const { next, view } = newSession(route, notice)
  next.sync = page.start(blankContent('', parentKey), view)
  session.value = next
  if (firstTitle) next.sync.edit({ ...next.sync.content, ...firstTitle }, [])
  firstTitle = undefined
  return next
}

async function open(route: string, id: string, isActive: () => boolean) {
  const { next, view } = newSession(route)
  try {
    next.sync = await page.open(id, view)
  } catch (error) {
    if (!isActive()) return
    if (error instanceof Failure && error.status < 500) {
      setRoute(startBlank('/new', null, error.reason), '/new')
      return
    }
    window.setTimeout(() => {
      if (isActive()) opening = open(route, id, isActive)
    }, REOPEN_MS)
    return
  }
  if (isActive()) session.value = next
  else next.sync.close()
}

function follow(route: string) {
  const current = session.peek()
  if (current?.route === route) return
  const isActive = beginOpen()
  current?.sync.close()
  session.value = null
  if (!route.startsWith('/new')) {
    drafts.value = null
    return
  }
  const params = new URLSearchParams(route.split('?')[1])
  const id = params.get('draft')
  if (id) opening = open(route, id, isActive)
  else startBlank(route, params.get('parent'))
}

/** Opens the form for a sub-ticket with the title as its first edit. */
export function newWithTitle(parent: TicketDetail, title: string) {
  firstTitle = { projectId: parent.projectId, title }
  go('/new?parent=' + encodeURIComponent(parent.key))
}

/** Deletes the open draft and leaves its form. False if it stays. Without a connection the recovery deletes it later. */
export async function discardDraft(next: string): Promise<boolean> {
  const deleted = session.peek()!.sync.discard()
  go(next, true)
  try {
    await deleted
  } catch (error) {
    if (!isLost(error) || error instanceof NoticeShown) {
      problem.value = (error as Error).message
      return false
    }
  }
  return true
}

/** Deletes a draft of the list. False if it stays. */
export function deleteDraft({ id, version }: Draft): Promise<boolean> {
  const isSelected = new URLSearchParams(path.peek().split('?')[1]).get('draft') === id
  if (isSelected && session.peek()) return discardDraft('/new')
  if (isSelected) go('/new', true)
  return act(() => page.remove(id, version))
}

export function startDrafts() {
  const save = () => void session.peek()?.sync.flush().catch(() => {})
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) save()
  })
  window.addEventListener('pagehide', save)
  const imported = page.importOld()
  effect(() => {
    const route = path.value
    untracked(() => follow(route))
  })
  effect(() => {
    const list = drafts.value
    untracked(() => page.remote(list))
  })
  effect(() => {
    const isStart = connections.value === 0
    untracked(() => session.peek()?.sync.online())
    // Without locks a later recovery could take the entry of another tab.
    if (!isStart && !navigator.locks) return
    void imported.then(() => opening).then(() => page.recover((text) => (problem.value = text)))
  })
}

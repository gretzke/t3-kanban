import { effect } from '@preact/signals'
import { render } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { viewportGaps } from './device.ts'
import { isBoard } from './logic.ts'
import { enter } from './motion.ts'
import {
  doc,
  board,
  boardRoute,
  connect,
  go,
  loadError,
  interrupted,
  message,
  notices,
  path,
  problem,
  preferences,
  question,
  questions,
  reconnect,
  ticket,
  standing,
} from './state.ts'
import { DocumentPage } from './document.tsx'
import { Archive } from './archive.tsx'
import { StandingPage } from './standing-page.tsx'
import { Board } from './board.tsx'
import { ProjectMenu } from './project-menu.tsx'
import { ChatPicker } from './chat.tsx'
import { Loading, MoveSheet } from './common.tsx'
import { startDrafts } from './draft-session.ts'
import { NewTicket, Ticket } from './ticket.tsx'
import { Questions, QuestionPage, Notifications, useQuestionView } from './inbox.tsx'
import { startPush } from './push.ts'
import { Icon, Mark } from './icons.tsx'
import { applyTheme } from './theme.ts'
import './style.css'

function Navigation() {
  const counts = board.value?.counts
  const route = path.value
  const inArchive = route === '/archive' || (route.startsWith('/t/') && !!ticket.value?.archivedAt)
  return (
    <header class="mast">
      <a class="brand" href={boardRoute.value}>
        <Mark size={32} />
        T3 Kanban
      </a>
      <nav>
        <ProjectMenu
          current={
            !inArchive &&
            (isBoard(route) || route.startsWith('/t/') || route.startsWith('/d/') || route.startsWith('/s/'))
          }
        />
        <a href="/q" aria-current={route.startsWith('/q') ? 'page' : undefined}>
          <Icon name="questions" />
          Questions{!!counts?.openQuestions && <b>{counts.openQuestions}</b>}
        </a>
        <a href="/n" aria-current={route === '/n' ? 'page' : undefined}>
          <Icon name="bell" />
          Notifications{!!counts?.unreadNotifications && <b>{counts.unreadNotifications}</b>}
        </a>
        <a href="/archive" aria-current={inArchive ? 'page' : undefined}>
          <Icon name="archive" />
          Archive
        </a>
        <a href="/new" aria-label="New ticket" class="primary">
          <Icon name="plus" size={22} />
          <span>New ticket</span>
        </a>
      </nav>
    </header>
  )
}

function Content() {
  const route = path.value
  const key = route.startsWith('/q/') ? route.slice(3) : ''
  const item = question.value?.key === key ? question.value : undefined
  const missing = item && 'missing' in item
  const detail = useQuestionView(key, missing ? undefined : item)
  if (!board.value) return loadError.value ? null : <Loading />
  const waitingForQuestions = (isBoard(route) || route === '/q') && !questions.value
  const waitingForNotices = route === '/n' && !notices.value
  if (!loadError.value && (waitingForQuestions || waitingForNotices)) return <Loading />
  if (isBoard(route)) return <Board />
  if (route === '/archive') return <Archive />
  if (route.startsWith('/new')) return <NewTicket />
  if (route === '/q') return <Questions />
  if (route === '/n') return <Notifications />
  if (doc.value && route.startsWith('/d/')) return <DocumentPage item={doc.value} />
  if (standing.value && route === '/s/' + standing.value.key) return <StandingPage key={route} live={standing.value} />
  if (ticket.value && route === '/t/' + ticket.value.key) return <Ticket key={route} item={ticket.value} />
  if (detail) return <QuestionPage key={route} item={detail} />
  return loadError.value || missing ? (
    <div class="empty">
      {missing && <h2>Question not found</h2>}
      <a class="action" href={boardRoute.value}>
        Back to board
      </a>
    </div>
  ) : (
    <Loading />
  )
}

function App() {
  const route = path.value
  const dismiss = problem.value ? () => (problem.value = '') : preferences.alert.value ? preferences.dismiss : null
  const text = message.value || (interrupted.value && (!isBoard(route) || !board.value) ? 'Reconnecting…' : '')
  const previous = useRef(route)
  const main = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    // The address of the form changes while the user types.
    const isSameForm = route.startsWith('/new') && previous.current.startsWith('/new')
    const enteringBoard = isBoard(route) && !isBoard(previous.current)
    if (previous.current !== route && !isSameForm && (enteringBoard || ['/q', '/n', '/archive', '/new'].includes(route))) {
      enter(main.current!, { opacity: 0.4 })
    }
    previous.current = route
  }, [route])
  return (
    <>
      <Navigation />
      <main ref={main}>
        <Content />
      </main>
      {text && (
        <div class="alert" role="alert">
          {text}
          {dismiss ? (
            <button aria-label="Dismiss" onClick={dismiss}>
              <Icon name="close" />
            </button>
          ) : (
            <button onClick={reconnect}>Retry</button>
          )}
        </div>
      )}
      <MoveSheet />
      <ChatPicker />
    </>
  )
}

document.addEventListener('click', (event) => {
  const link = (event.target as Element).closest('a')
  if (
    !link ||
    link.target ||
    link.hasAttribute('download') ||
    event.defaultPrevented ||
    event.button ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return
  if (link.origin === location.origin) {
    event.preventDefault()
    const url = link.pathname + link.search
    if (url === path.value) window.scrollTo(0, 0)
    else go(url)
  }
})
// Safari pans the visual viewport when the keyboard covers a fixed action bar.
const viewport = window.visualViewport
if (viewport) {
  // On iOS innerHeight can shrink while fixed elements still span the layout viewport.
  const box = document.createElement('div')
  box.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none'
  document.body.append(box)
  const inset = () => {
    const { pan, keyboard } = viewportGaps(box.getBoundingClientRect(), viewport, window.scrollY)
    const style = document.documentElement.style
    style.setProperty('--pan', pan + 'px')
    style.setProperty('--keyboard', keyboard + 'px')
  }
  viewport.addEventListener('resize', inset)
  viewport.addEventListener('scroll', inset)
  inset()
}
effect(() => {
  if (board.value) applyTheme(board.value.theme)
})
startDrafts()
connect()
void startPush()
render(<App />, document.getElementById('app')!)

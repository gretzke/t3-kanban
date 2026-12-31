import type { TargetedKeyboardEvent } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ChatControls } from './chat.tsx'
import { Dial, Project, projectItems, Sheet, useKeptOrder, useMediaQuery } from './common.tsx'
import { Icon } from './icons.tsx'
import { boardProjects, go, path, project, selectProject } from './state.ts'
import './project-menu.css'

// Only the grid should move when a key brings another choice into view.
function focusEntry(entry: HTMLElement | null | undefined) {
  if (!entry) return
  entry.focus({ preventScroll: true })
  const grid = entry.closest<HTMLElement>('.project-grid')
  if (!grid) return
  const box = entry.getBoundingClientRect()
  const bounds = grid.getBoundingClientRect()
  if (box.top < bounds.top + 4) grid.scrollTop += box.top - bounds.top - 4
  else if (box.bottom > bounds.bottom - 4) grid.scrollTop += box.bottom - bounds.bottom + 4
}

// Navigate the rendered rows. The divider can interrupt a partial row, and
// the number of columns depends on both the window and the project count.
function navigate(event: TargetedKeyboardEvent<HTMLDivElement>) {
  const { key, currentTarget } = event
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
  const entries = [...currentTarget.querySelectorAll<HTMLButtonElement>('.project-choice')]
  const target = event.target as Element
  const row = target.closest('.project-entry') ?? target
  const index = entries.findIndex((entry) => row.contains(entry))
  if (index < 0) return
  event.preventDefault()
  const current = entries[index]
  // The overview sits outside the scrolling grid.
  const top = (entry: HTMLElement) => entry === entries[0] ? -1 : entry.offsetTop
  let next
  if (key === 'Home') next = entries[0]
  else if (key === 'End') next = entries.at(-1)
  else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const neighbor = entries[index + (key === 'ArrowLeft' ? -1 : 1)]
    if (neighbor && top(neighbor) === top(current)) next = neighbor
  } else {
    const down = key === 'ArrowDown'
    const candidates = down ? entries.slice(index + 1) : entries.slice(0, index).reverse()
    const adjacent = candidates.filter((entry) => top(entry) !== top(current))
    const line = adjacent.filter((entry) => top(entry) === top(adjacent[0]))
    next = line.find((entry) => entry.offsetLeft === current.offsetLeft) ?? line[0]
  }
  focusEntry(next)
}

function ProjectList({ close }: { close: (restoreFocus?: boolean) => void }) {
  // Keyed entries can move across the divider during a live refresh.
  // Browsers drop focus when they move the focused node in the DOM.
  const focused = useRef<HTMLElement | null>(null)
  const row = useRef<Element | null>(null)
  const overview = useRef<HTMLButtonElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const scroll = useRef(0)
  const listed = useKeptOrder(boardProjects.value)
  useLayoutEffect(() => {
    if (document.activeElement === document.body && focused.current) {
      const target = focused.current.isConnected
        ? focused.current
        : (row.current?.isConnected && row.current.querySelector<HTMLElement>('.project-choice')) || overview.current
      target?.focus({ preventScroll: true })
    }
    if (grid.current) grid.current.scrollTop = scroll.current
  })
  function choose(id: string, detail: number) {
    close(detail === 0 && path.value === '/')
    selectProject(id)
    if (path.value === '/') window.scrollTo(0, 0)
    else go('/')
  }
  return (
    <div
      class="project-list"
      onKeyDown={navigate}
      onFocusIn={(event) => {
        focused.current = event.target as HTMLElement
        row.current = focused.current.closest('.project-entry')
      }}
    >
      <button
        ref={overview}
        class="project-choice overview"
        aria-pressed={!project.value}
        onClick={(event) => choose('', event.detail)}
      >
        <Icon name="board" size={18} />
        Show overview
        {!project.value && <Icon name="check" size={17} />}
      </button>
      <div
        class="project-grid"
        ref={grid}
        onScroll={(event) => (scroll.current = event.currentTarget.scrollTop)}
      >
        {projectItems(listed, (p) => (
          <div class="project-entry" key={p.id}>
            <button
              class="project-choice"
              aria-pressed={p.id === project.value}
              title={p.label}
              onClick={(event) => choose(p.id, event.detail)}
            >
              <span class="project-name">
                <Project id={p.id} />
                {p.dispatcher?.lost && <span class="failed">Dispatcher lost</span>}
              </span>
              {p.id === project.value && <Icon name="check" size={16} />}
              {!!p.counts.in_progress && (
                <span class="project-count" aria-label={p.counts.in_progress + ' in progress'}>
                  <Dial status="in_progress" />
                  {p.counts.in_progress}
                </span>
              )}
            </button>
            <ChatControls item={p} close={close} />
          </div>
        ))}
      </div>
    </div>
  )
}

type Mode = 'closed' | 'hover' | 'pinned'

export function ProjectMenu({ current, selector = false }: { current?: boolean; selector?: boolean }) {
  const wide = useMediaQuery('(min-width: 850px)')
  const route = path.value
  const [mode, setMode] = useState<Mode>('closed')
  const timer = useRef<number | undefined>(undefined)
  const trigger = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const keyboard = useRef(false)
  const fromPreview = useRef(false)
  const open = mode !== 'closed'
  function change(next: Mode) {
    clearTimeout(timer.current)
    setMode(next)
  }
  const close = () => change('closed')
  function closePanel(restoreFocus = false) {
    close()
    if (restoreFocus) trigger.current?.focus({ preventScroll: true })
  }
  function focusChoice() {
    focusEntry(root.current?.querySelector<HTMLElement>('.project-choice[aria-pressed=true]'))
  }
  function pin(focus: boolean) {
    fromPreview.current = mode === 'hover'
    keyboard.current = focus
    change('pinned')
  }
  useLayoutEffect(() => {
    close()
    return () => clearTimeout(timer.current)
  }, [wide, route])
  useLayoutEffect(() => {
    if (mode === 'pinned' && keyboard.current) focusChoice()
  }, [mode])
  useLayoutEffect(() => {
    if (!open || (!wide && mode !== 'hover')) return
    function outside(event: Event) {
      if (!root.current?.contains(event.target as Node)) close()
    }
    function dismiss(event: KeyboardEvent) {
      const back = event.key === 'Tab' && event.shiftKey && event.target === root.current?.querySelector('.overview')
      if (event.key !== 'Escape' && !back) return
      event.preventDefault()
      event.stopPropagation()
      closePanel(mode === 'pinned' || root.current?.contains(document.activeElement))
    }
    document.addEventListener('keydown', dismiss, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('keydown', dismiss, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
    }
  }, [mode, wide])

  const title = selector && (project.value ? <Project id={project.value} /> : 'All projects')
  if (selector && wide) return <h1 class="project-title">{title}</h1>
  return (
    <div
      ref={root}
      class={selector ? 'project-selector' : 'board-switch'}
      data-from-preview={(mode === 'pinned' && fromPreview.current) || undefined}
      onPointerEnter={(event) => {
        if (selector || event.pointerType !== 'mouse') return
        clearTimeout(timer.current)
        if (!open) timer.current = window.setTimeout(() => change('hover'), 180)
      }}
      onPointerLeave={(event) => {
        if (selector || event.pointerType !== 'mouse') return
        clearTimeout(timer.current)
        if (mode === 'hover') timer.current = window.setTimeout(close, 250)
      }}
    >
      <button
        ref={trigger}
        class={selector ? 'project-menu' : 'board-button'}
        aria-label={selector ? 'Choose project' : undefined}
        aria-current={current ? 'page' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(event) => {
          if (mode !== 'pinned') pin(event.detail === 0)
          else if (event.detail === 0) focusChoice()
          else close()
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            pin(true)
            if (mode === 'pinned') focusChoice()
          }
        }}
      >
        {selector ? title : (
          <>
            <Icon name="board" />
            Board
          </>
        )}
        <Icon name="down" size={16} />
      </button>
      {open && wide && (
        <div
          class="project-panel"
          data-pinned={mode === 'pinned' || undefined}
          role="dialog"
          aria-label="Projects"
          style={{ '--columns': Math.max(1, Math.min(5, Math.ceil(boardProjects.value.length / 3))) }}
        >
          <ProjectList close={closePanel} />
        </div>
      )}
      {open && !wide && (
        <Sheet title="Projects" close={close} preview={mode === 'hover'}>
          <ProjectList close={close} />
        </Sheet>
      )}
    </div>
  )
}

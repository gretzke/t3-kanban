import type { TargetedKeyboardEvent } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { LIMITS, type Project as ProjectData, type SubProject } from '../src/shared/types.ts'
import { areaName, chatStatus } from './logic.ts'
import { ChatControls, ChatStatus } from './chat.tsx'
import { Dial, Project, projectItems, Sheet, useKeptOrder, useMediaQuery } from './common.tsx'
import { Icon } from './icons.tsx'
import { boardProjects, projectSheet, go, path, project, selectProject, selectedProject, subProject } from './state.ts'
import './project-menu.css'

// Only the grid should move when a key brings another choice into view.
function focusEntry(entry: HTMLElement | null | undefined) {
  if (!entry) return
  entry.focus({ preventScroll: true })
  revealEntry(entry)
}

function revealEntry(entry: HTMLElement) {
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
  // Groups in the same grid row can have different numbers of children.
  const box = (el: HTMLElement) => el.getBoundingClientRect()
  const { top, bottom, left } = box(current)
  const rest = entries.slice(1)
  let next
  if (key === 'Home') next = entries[0]
  else if (key === 'End') next = entries.at(-1)
  else if (!index) next = key === 'ArrowDown' ? rest[0] : null
  else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const sign = key === 'ArrowLeft' ? -1 : 1
    const others = rest.filter((el) => (box(el).left - left) * sign > 0 && box(el).top < bottom && box(el).bottom > top)
    const distance = (el: HTMLElement) => Math.abs(box(el).left - left) + Math.abs(box(el).top - top)
    next = others.sort((a, b) => distance(a) - distance(b))[0]
  } else {
    const up = key === 'ArrowUp'
    const others = rest.filter((el) => (up ? box(el).bottom <= top : box(el).top >= bottom))
    const gap = (el: HTMLElement) => (up ? top - box(el).bottom : box(el).top - bottom)
    const offset = (el: HTMLElement) => Math.abs(box(el).left - left)
    next = others.sort((a, b) => gap(a) - gap(b) || offset(a) - offset(b))[0] ?? (up ? entries[0] : null)
  }
  focusEntry(next)
}

function Entry({
  item,
  part,
  choose,
  close,
}: {
  item: ProjectData
  part?: SubProject
  choose: (id: string, detail: number, part?: number) => void
  close: () => void
}) {
  const name = areaName(item, part)
  const area = part ?? item
  const active = item.id === project.value && part?.id === subProject.value?.id
  const count = area.counts.in_progress
  const label = !part && item.subProjects.length ? item.label + ', whole project' : name
  return (
    <div class={part ? 'project-entry part-entry' : 'project-entry'}>
      <button
        class="project-choice"
        aria-pressed={active}
        aria-label={[
          label,
          count ? count + ' in progress' : '',
          chatStatus(area),
          area.dispatcher?.lost && 'Dispatcher lost',
        ]
          .filter(Boolean)
          .join(', ')}
        title={label}
        onClick={(event) => choose(item.id, event.detail, part?.id)}
      >
        <span class="project-name">
          {part ? <span>{part.name}</span> : <Project id={item.id} />}
          <ChatStatus area={area} />
        </span>
        {active && <Icon name="check" size={16} />}
        {!!count && (
          <span class="project-count">
            <Dial status="in_progress" />
            {count}
          </span>
        )}
      </button>
      <ChatControls item={item} part={part} close={close} />
    </div>
  )
}

function ProjectList({ close }: { close: (restoreFocus?: boolean) => void }) {
  // Keyed entries can move across the divider during a live refresh.
  // Browsers drop focus when they move the focused node in the DOM.
  const focused = useRef<HTMLElement | null>(null)
  const row = useRef<Element | null>(null)
  const group = useRef<Element | null>(null)
  const overview = useRef<HTMLButtonElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const scroll = useRef(0)
  const position = useRef(0)
  function offset(entry: HTMLElement) {
    return entry.getBoundingClientRect().top - grid.current!.getBoundingClientRect().top + grid.current!.scrollTop
  }
  const listed = useKeptOrder(boardProjects.value)
  useLayoutEffect(() => {
    if (!grid.current) return
    grid.current.scrollTop = scroll.current
    if (document.activeElement === document.body && focused.current) {
      const target = focused.current.isConnected
        ? focused.current
        : (row.current?.isConnected && row.current.querySelector<HTMLElement>('.project-choice')) ||
          (group.current?.isConnected && group.current.querySelector<HTMLElement>('.project-choice')) ||
          overview.current
      focusEntry(target)
    } else if (focused.current && document.activeElement === focused.current && grid.current.contains(focused.current)) {
      // A keyed row can move without losing focus. Leave manual scrolling alone.
      const next = offset(focused.current)
      if (next !== position.current) revealEntry(focused.current)
      position.current = next
    }
  })
  useLayoutEffect(() => {
    // The sheet has to be visible before the browser can measure its rows.
    const frame = requestAnimationFrame(() => {
      const current = grid.current?.querySelector<HTMLElement>('.part-entry [aria-pressed=true]')
      if (current && !scroll.current) revealEntry(current)
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  function choose(id: string, detail: number, part?: number) {
    close(detail === 0 && path.value === '/')
    selectProject(id, part)
    if (path.value === '/') window.scrollTo(0, 0)
    else go('/')
  }
  return (
    <div
      class="project-list"
      onKeyDown={navigate}
      onFocusIn={(event) => {
        focused.current = event.target as HTMLElement
        position.current = offset(focused.current)
        row.current = focused.current.closest('.project-entry')
        group.current = focused.current.closest('.project-group')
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
      <div class="project-grid" ref={grid} onScroll={(event) => (scroll.current = event.currentTarget.scrollTop)}>
        {projectItems(listed, (p) => {
          const canAdd =
            !p.hidden &&
            p.subProjects.length < LIMITS.subProjects &&
            (p.subProjects.length > 0 || p.id === project.value)
          const rows = 1 + p.subProjects.length + Number(canAdd)
          return (
            <div
              class="project-group"
              key={p.id}
              style={{ '--rows': rows }}
              data-many={p.subProjects.length >= 6 || undefined}
            >
              <Entry item={p} choose={choose} close={close} />
              {p.subProjects.map((part) => (
                <Entry key={part.id} item={p} part={part} choose={choose} close={close} />
              ))}
              {canAdd && (
                <button
                  class="project-choice add-sub-project"
                  aria-label={'New sub-project in ' + p.label}
                  onClick={() => {
                    close()
                    projectSheet.value = { projectId: p.id, form: 'new' }
                  }}
                >
                  <Icon name="plus" size={17} /> New sub-project
                </button>
              )}
            </div>
          )
        })}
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

  const part = selector && subProject.value
  const title =
    selector &&
    (part ? (
      <span class="sub-project-title">
        <Project id={project.value} />
        <span>{part.name}</span>
      </span>
    ) : project.value ? (
      <Project id={project.value} />
    ) : (
      'All projects'
    ))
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
        aria-label={
          selector
            ? part && selectedProject.value
              ? 'Choose project, ' + areaName(selectedProject.value, part)
              : 'Choose project'
            : undefined
        }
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
        {selector ? (
          title
        ) : (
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

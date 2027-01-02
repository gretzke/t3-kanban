import type { ComponentChildren } from 'preact'
import { ThemeSettings } from './theme-settings.tsx'
import { StandingList } from './standing-list.tsx'
import { computed } from '@preact/signals'
import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'preact/hooks'
import {
  STATUS_LABELS,
  type Question,
  type DocSummary,
  type TicketSummary,
  type Status,
} from '../src/shared/types.ts'
import { rankOf } from '../src/shared/order.ts'
import {
  board,
  preferences,
  now,
  ticketsByKey,
  questions,
  project,
  subProject,
  selectedProject,
  projectSheet,
  boardProjects,
  boardContent,
  boardRoute,
  selectProject,
  tag,
  boardSearch,
  lastMove,
  grouped,
  moving,
  move,
  interrupted,
  reconnect,
} from './state.ts'
import {
  areaName,
  chatStatus,
  launchFailed,
  deliveryIssue,
  groups,
  tagsOf,
  place,
  openQuestions,
  openQuestionsByTicket,
  headerChat,
} from './logic.ts'
import { ProgressMark, Project, Sheet, Dial, Switch, useMediaQuery } from './common.tsx'
import { api } from './api.ts'
import { ignoreRepeat } from './answers.ts'
import { moveFocus } from './device.ts'
import { AnswerSheet, Recommended, choices, useAnswer, Receipt, useQuestionView, pendingAnswer } from './inbox.tsx'
import { BoardChat, ChatControls, LaunchState } from './chat.tsx'
import { ProjectMenu } from './project-menu.tsx'
import { motion, reducedMotion, enter } from './motion.ts'
import { formatDate } from './dates.ts'
import { StartLabel } from './start.tsx'
import { PriorityMark } from './priority.tsx'
import { Icon, Mark } from './icons.tsx'

interface FilterProps {
  children?: ComponentChildren
  tickets: TicketSummary[]
  issues: (TicketSummary | Question)[]
  search: string
  setSearch: (q: string) => void
}

function Filters({ tickets, issues, search, setSearch, children }: FilterProps) {
  const [dialog, setDialog] = useState('')
  const [searching, setSearching] = useState(!!search)
  const close = () => setDialog('')
  const item = selectedProject.value
  const part = subProject.value
  useLayoutEffect(close, [project.value, part?.id])
  const failed = launchFailed(part) || !!part?.dispatcher?.lost
  const row = (
    <div class="filter-row">
      <div class="filter-controls">
        <a class="board-mark" aria-label="T3 Kanban" href={boardRoute.value}>
          <Mark size={26} />
        </a>
        <ProjectMenu selector />
        {item && <ChatControls header item={item} {...headerChat(item, part)} />}
        {item && part && (
          <button
            class={failed ? 'manage-part failed' : 'manage-part'}
            aria-label={'Manage ' + areaName(item, part)}
            title={part.dispatcher?.lost ? 'Dispatcher lost' : chatStatus(part) || 'Manage sub-project'}
            onClick={() => (projectSheet.value = { projectId: project.value, subProjectId: part.id })}
          >
            <Icon name={failed ? 'failed' : 'more'} />
          </button>
        )}
        <div class="grow" />
        <div class="tools">
          <button
            aria-label="Search"
            aria-pressed={searching}
            onClick={() => {
              if (!searching) window.scrollTo(0, 0)
              setSearching(!searching)
              setSearch('')
            }}
          >
            <Icon name="search" />
          </button>
          <button
            aria-label="Filter"
            class="filter"
            aria-pressed={!!tag.value || grouped.value}
            onClick={() => setDialog('Filter')}
          >
            <Icon name="filter" />
            <span>Filter</span>
          </button>
          <button aria-label="Settings" title="Settings" aria-haspopup="dialog" onClick={() => setDialog('Settings')}>
            <Icon name="settings" />
          </button>
        </div>
      </div>
      <div class="board-indicators">
        {(tag.value || grouped.value) && (
          <button
            class="reset"
            onClick={() => {
              tag.value = ''
              grouped.value = false
            }}
          >
            <span>{tag.value || 'By tag'}</span>
            <Icon name="close" size={16} />
          </button>
        )}
        {preferences.settings.value?.tokenSaver === 'on' && (
          <button
            class="token-saver"
            aria-label="Token saver is on, open settings"
            aria-haspopup="dialog"
            onClick={() => setDialog('Settings')}
          >
            <Icon name="leaf" size={18} />
            Token saver
          </button>
        )}
      </div>
    </div>
  )
  return (
    <header class="filters">
      {row}
      {searching && (
        <input
          autoFocus
          type="search"
          aria-label="Search tickets"
          placeholder="Search tickets"
          value={search}
          onInput={(e) => setSearch(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setSearch('')
              setSearching(false)
            }
          }}
        />
      )}
      {item && <LaunchState item={item} part={part} />}
      {dialog === 'Delivery issues' && (
        <Sheet title={dialog} close={close}>
          {issues.map((item) => (
            <a key={item.key} class="issue-link" href={('question' in item ? '/q/' : '/t/') + item.key}>
              <div class="line">
                <Project id={item.projectId} part={item.subProject?.name} />
                <span class="grow" />
                <span class="failed">{deliveryIssue(item.delivery)}</span>
              </div>
              <h3>{'question' in item ? item.question : item.title}</h3>
            </a>
          ))}
        </Sheet>
      )}
      {dialog === 'Settings' && <ThemeSettings close={close} />}
      {dialog === 'Filter' && (
        <Sheet title={dialog} close={close}>
          <Switch label="Group by tag" checked={grouped.value} onChange={() => (grouped.value = !grouped.value)} />
          <div class="tag-list">
            {['', ...tagsOf(tickets)].map((name) => (
              <button
                aria-pressed={name === tag.value}
                class="row"
                onClick={() => {
                  tag.value = name
                  window.scrollTo(0, 0)
                  close()
                }}
              >
                <span>{name ? '#' + name : 'All tags'}</span>
                {name === tag.value && <Icon name="check" />}
              </button>
            ))}
          </div>
        </Sheet>
      )}
      {interrupted.value && (
        <div class="connection" role="alert">
          Reconnecting… <button onClick={reconnect}>Retry</button>
        </div>
      )}
      {children}
      {!!issues.length && (
        <button
          class="issues"
          aria-label={'Delivery issues, ' + issues.length}
          onClick={() => setDialog('Delivery issues')}
        >
          <Icon name="failed" size={18} />
          Delivery issues
          <b>{issues.length}</b>
          <Icon name="next" size={14} />
        </button>
      )}
    </header>
  )
}

const scheduledParts = computed(() => {
  const parts = new Map<string, TicketSummary[]>()
  for (const t of board.value?.tickets ?? []) {
    if (!t.parent || !(t.startAt || t.lateSince)) continue
    const list = parts.get(t.parent.key) ?? []
    list.push(t)
    parts.set(t.parent.key, list)
  }
  return parts
})

function Elapsed({ date }: { date: string }) {
  const start = new Date(date)
  const minutes = Math.max(0, Math.floor((now.value - start.getTime()) / 60000))
  const duration =
    minutes === 0
      ? '<1 min'
      : minutes < 60
        ? minutes + ' min'
        : minutes < 1440
          ? Math.floor(minutes / 60) + ' h'
          : Math.floor(minutes / 1440) + ' d'
  return (
    <time class="elapsed" dateTime={date} title={formatDate(start, 'exact')}>
      {duration}
    </time>
  )
}

const ticketQuestions = computed(() => openQuestionsByTicket(questions.value ?? [], ticketsByKey.value))

function QuestionIndicator({
  count,
  blocking: blocked,
  running,
}: {
  count: number
  blocking: boolean
  running: boolean
}) {
  return (
    <span
      class={blocked ? 'has-question paused' : 'has-question waiting'}
      role="img"
      aria-label={blocked ? 'Work blocked' : count === 1 ? 'Open question' : count + ' open questions'}
    >
      <Icon name={blocked ? 'pause' : 'questions'} size={18} />
      {!running && count}
    </span>
  )
}

interface CardProps {
  item: TicketSummary
  sparse: boolean
  moved: boolean
  badge?: { count: number; blocking: boolean }
}

// Reuse unchanged cards during a move. Project and elapsed time subscribe separately.
function Card({ item, sparse, moved, badge }: CardProps) {
  return useMemo(
    () => <TicketCard item={item} sparse={sparse} moved={moved} badge={badge} />,
    [item, sparse, moved, badge?.count, badge?.blocking],
  )
}

function TicketCard({ item, sparse, moved, badge }: CardProps) {
  const touch = useRef<Touch | null>(null)
  const hold = useRef<number | undefined>(undefined)
  const held = useRef(false)
  const cancelHold = () => window.clearTimeout(hold.current)
  const card = useRef<HTMLElement>(null)
  const dragging = useRef(false)
  function finishDrag() {
    if (dragging.current) document.body.classList.remove('dragging')
    dragging.current = false
  }
  useLayoutEffect(
    () => () => {
      cancelHold()
      finishDrag()
    },
    [],
  )
  useLayoutEffect(() => {
    if (moved && card.current) enter(card.current, { transform: 'translateY(-10px)', opacity: 0.4 })
  }, [moved])
  const cover = item.cover
  const wait = item.delivery?.reason === 'no_orchestrator' && boardContent.value.cardWait(item)
  const issue = wait ? null : deliveryIssue(item.delivery)
  const running = item.status === 'in_progress'
  const overview = running && !project.value
  return (
    <article
      ref={card}
      class="card"
      onDragEnd={finishDrag}
      data-key={item.key}
      draggable
      onDragStart={(e) => {
        if (touch.current) {
          e.preventDefault()
          return
        }
        dragging.current = true
        document.body.classList.add('dragging')
        e.dataTransfer!.setData('application/x-ticket', item.key)
        e.dataTransfer!.effectAllowed = 'move'
      }}
      onContextMenu={(e) => {
        if (touch.current || held.current) e.preventDefault()
      }}
      onTouchCancel={() => {
        cancelHold()
        touch.current = null
      }}
      onTouchStart={(e) => {
        cancelHold()
        held.current = false
        touch.current = e.touches.length === 1 ? e.touches[0] : null
        if (!touch.current || !(e.target as Element).closest('.open-card')) return
        hold.current = window.setTimeout(() => {
          held.current = true
          moving.value = { key: item.key, held: true }
        }, 450)
      }}
      onTouchMove={(e) => {
        const start = touch.current
        const point = e.touches[0]
        if (
          !start ||
          e.touches.length !== 1 ||
          Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > 9
        )
          cancelHold()
      }}
      onTouchEnd={(e) => {
        cancelHold()
        if (held.current) {
          e.preventDefault()
          touch.current = null
          held.current = false
          return
        }
        const a = touch.current,
          b = e.changedTouches[0]
        touch.current = null
        if (a && a.clientX - b.clientX > 65 && Math.abs(a.clientY - b.clientY) < 35) {
          e.preventDefault()
          moving.value = { key: item.key }
        }
      }}
    >
      {sparse && !project.value && (
        <button
          class="card-project"
          onClick={() => {
            selectProject(item.projectId)
          }}
        >
          <Project id={item.projectId} />
          <Icon name="next" size={16} />
        </button>
      )}
      <a class="open-card" draggable={false} href={'/t/' + item.key}>
        {!sparse && !running && !project.value && <Project id={item.projectId} />}
        <h3>
          <PriorityMark value={item.priority} />
          {item.title}
        </h3>
        <div class="meta">
          <StartLabel item={item} />
          {wait && <span class="card-issue"><Icon name="clock" size={15} />{wait}</span>}
          {issue && (
            <span role="img" class={'card-issue ' + (item.delivery?.reason ? 'waiting' : 'failed')} aria-label={issue}>
              <Icon name="failed" size={15} />
              <span>{issue}</span>
            </span>
          )}
          <PartName item={item} />
          <span>{item.key}</span>
          {!overview && item.tags.map((name) => <span class="tag">{name}</span>)}
          {item.progress && <ProgressMark value={item.progress} />}
          {badge && <QuestionIndicator {...badge} running={running} />}
          {!running && !!item.docCount && (
            <span aria-label={item.docCount + ' docs'}>
              <Icon name="document" size={15} />
              {item.docCount}
            </span>
          )}
          {!running && !!item.commentCount && (
            <span>
              <Icon name="comment" size={15} />
              {item.commentCount}
            </span>
          )}
          {item.progress &&
            scheduledParts.value.get(item.key)?.map((part) => <StartLabel key={part.key} item={part} part />)}
        </div>
        {running && <Elapsed date={item.statusChangedAt} />}
        {cover && (
          <div class="cover">
            {(cover.previewUrl || cover.kind === 'image') && (
              <img
                draggable={false}
                loading="lazy"
                decoding="async"
                src={cover.previewUrl || cover.url}
                alt={cover.name}
              />
            )}
            {cover.kind === 'video' && <Icon name="play" />}
          </div>
        )}
      </a>
      <button class="move" aria-label={'Move ' + item.key} onClick={() => (moving.value = { key: item.key })}>
        <Icon name="move" size={17} />
      </button>
    </article>
  )
}

const columnOrder: Status[] = ['todo', 'in_progress', 'review', 'backlog', 'done']

// The two side lanes share a grid row to keep the DOM in reading order.
// Give each lower section the height of its own predecessor, so a long
// Todo list does not push Done away from Review.
function laneHeight(element: HTMLElement | null) {
  if (!element) return
  const grid = element.parentElement!
  const property = element.classList.contains('todo') ? '--todo-height' : '--decisions-height'
  // Back restores the page scroll before the first ResizeObserver callback.
  grid.style.setProperty(property, element.getBoundingClientRect().height + 'px')
  const observer = new ResizeObserver(([entry]) => {
    grid.style.setProperty(property, entry.borderBoxSize[0].blockSize + 'px')
  })
  observer.observe(element)
  return () => {
    observer.disconnect()
    grid.style.removeProperty(property)
  }
}

function ColumnLinks({ tickets }: { tickets: TicketSummary[] }) {
  return (
    <div class="column-links" role="group" aria-label="Jump to column">
      {columnOrder.map((status) => {
        const count = tickets.filter((t) => t.status === status).length
        if (!count) return null
        return (
          <button
            key={status}
            onClick={() => {
              const column = document.querySelector<HTMLElement>('.workspace .column.' + status)
              column?.scrollIntoView()
              column?.querySelector('h2')?.focus({ preventScroll: true })
            }}
          >
            <span>
              <Dial status={status} />
              {count}
            </span>
            {STATUS_LABELS[status]}
          </button>
        )
      })}
    </div>
  )
}

function Column({
  status,
  tickets,
  sparse = false,
  measure = false,
}: {
  status: Status
  tickets: TicketSummary[]
  sparse?: boolean
  measure?: boolean
}) {
  const [hover, setHover] = useState<{ target: string; after: boolean } | null>(null)
  const running = status === 'in_progress' && !project.value && !sparse
  const byProject = new Map<string, TicketSummary[]>()
  for (const item of tickets) {
    const id = running ? item.projectId : ''
    if (!byProject.has(id)) byProject.set(id, [])
    byProject.get(id)!.push(item)
  }
  return (
    <section
      ref={measure ? laneHeight : undefined}
      class={'column ' + status + (hover ? ' drop' : '')}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes('application/x-ticket')) return
        e.preventDefault()
        const card = (e.target as Element).closest<HTMLElement>('.card')
        const box = card?.getBoundingClientRect()
        const target = card?.dataset.key ?? ''
        const after = !!box && e.clientY > box.top + box.height / 2
        if (hover?.target !== target || hover.after !== after) setHover({ target, after })
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHover(null)
      }}
      onDrop={(e) => {
        e.preventDefault()
        document.body.classList.remove('dragging')
        const key = e.dataTransfer?.getData('application/x-ticket')
        if (key && hover && key !== hover.target) move(key, status, place(tickets, key, hover.target, hover.after))
        setHover(null)
      }}
    >
      <div class="column-heading">
        <h2 tabIndex={-1}>
          <Dial status={status} />
          {STATUS_LABELS[status]}
          {!!tickets.length && <span>{tickets.length}</span>}
        </h2>
      </div>
      {[...byProject]
        .sort((a, b) => rankOf(a[1][0]!) - rankOf(b[1][0]!) || b[1].length - a[1].length)
        .map(([id, items]) => (
          <div key={id} class={id ? 'branch' : 'pile'}>
            {id && (
              <div class="branch-heading">
                <button class="branch-head" onClick={() => selectProject(id)}>
                  <Project id={id} />
                  <Icon name="next" size={14} />
                </button>
                <BoardChat id={id} tickets={items} />
              </div>
            )}
            {items.map((item) => (
              <div
                key={item.key}
                class={'slot ' + (hover?.target === item.key ? (hover.after ? 'after' : 'before') : '')}
              >
                <Card
                  item={item}
                  sparse={sparse}
                  badge={ticketQuestions.value.get(item.key)}
                  moved={lastMove.value === item.key}
                />
              </div>
            ))}
          </div>
        ))}
    </section>
  )
}

type Reply = ReturnType<typeof useAnswer>
function QuickReply({
  item,
  details,
  reply,
  pin,
  dismiss,
}: {
  item: Question
  details: () => void
  reply: Reply
  pin: () => void
  dismiss: () => void
}) {
  const { selected, select, busy, error, closed } = reply
  if (closed)
    return (
      <>
        {closed.text && (
          <div class="closed-answer">
            <p>{closed.text}</p>
          </div>
        )}
        <button class="quick-send" onClick={dismiss}>
          {closed.message}
          <Icon name="close" />
        </button>
      </>
    )
  const short =
    item.options.length > 0 &&
    item.options.join('').length <= 34 &&
    item.options.length <= 3 &&
    item.options.every((o) => o.length <= 19)
  if (reply.receipt) return null
  return (
    <>
      <div class="quick">
        {short &&
          choices(item).map(({ index, text, recommended }) => (
            <button
              key={index}
              disabled={busy}
              aria-pressed={selected === index}
              onClick={() => {
                pin()
                select(index === selected ? null : index)
              }}
            >
              {recommended && <Recommended />}
              {text}
            </button>
          ))}
        <button
          class="answer"
          disabled={busy}
          aria-label={short ? 'Context and other answers' : undefined}
          onClick={details}
        >
          {short ? (
            <Icon name="more" />
          ) : (
            <>
              Answer <Icon name="reply" size={16} />
            </>
          )}
        </button>
      </div>
      {error && (
        <div role="alert" class="reply-error">
          {error}
        </div>
      )}
      {short && selected !== null && (
        <button
          class="quick-send"
          aria-disabled={busy || undefined}
          onKeyDown={ignoreRepeat}
          onClick={(e) => {
            pin()
            reply.click(e)
          }}
        >
          {error ? 'Retry' : 'Send answer'}
          <Icon name="send" size={17} />
        </button>
      )}
    </>
  )
}

/** For a place that does not repeat the project. Nothing if the board shows only this sub-project. */
function PartName({ item }: { item: Pick<TicketSummary | Question, 'subProject'> }) {
  if (!item.subProject || subProject.value) return null
  return (
    <span class="card-part">
      <Icon name="sub-project" size={14} />
      <span>{item.subProject.name}</span>
    </span>
  )
}

function TicketDocs({ item }: { item: TicketSummary }) {
  const [docs, setDocs] = useState<DocSummary[]>([])
  useEffect(() => {
    let active = true
    void api.ticket(item.key).then(
      (t) => {
        if (active) setDocs(t.docs)
      },
      () => {
        if (active) setDocs([])
      },
    )
    return () => {
      active = false
    }
  }, [item.key, item.updatedAt, item.docCount])
  if (!docs.length)
    return (
      <a class="reference" href={'/t/' + item.key}>
        <Icon name="document" size={17} />
        {item.title}
      </a>
    )
  return (
    <>
      {docs.map((doc) => (
        <a key={doc.key} class="reference doc-link" href={'/d/' + doc.key}>
          <Icon name="document" size={17} />
          {doc.title}
        </a>
      ))}
    </>
  )
}

function ProjectHistory({ docs, answers }: { docs: TicketSummary[]; answers: Question[] }) {
  return (
    <aside class="project-history">
      {!!docs.length && (
        <section>
          <h2>
            <Icon name="document" />
            Docs
          </h2>
          {docs.slice(0, 4).map((t) => (
            <TicketDocs key={t.key} item={t} />
          ))}
          {docs.slice(4).map((t) => (
            <a class="reference" href={'/t/' + t.key}>
              {t.title}
            </a>
          ))}
        </section>
      )}
      {!!answers.length && (
        <section>
          <h2>
            <Icon name="reply" />
            Answers
          </h2>
          {answers.slice(0, 3).map((q) => (
            <a class="response" href={'/q/' + q.key}>
              <strong>{q.question}</strong>
              <span>{q.answer!.text}</span>
            </a>
          ))}
        </section>
      )}
    </aside>
  )
}

function Decisions({
  items,
  current,
  setFocus,
  details,
}: {
  items: Question[]
  current: Question
  setFocus: (key: string) => void
  details: () => void
}) {
  const reply = useAnswer(current, {
    view: 'slip',
    queue: () => openQuestions(boardContent.value.related),
    open: (next) => setFocus(next.key),
  })
  const index = items.findIndex((q) => q.key === current.key)
  const deck = useRef<HTMLDivElement>(null)
  const previous = useRef<HTMLDivElement | null>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // The heading takes the focus, so that a second Enter does nothing.
  useLayoutEffect(() => {
    if (reply.arrived()) moveFocus(heading.current, deck.current)
  }, [current.key])
  // Keep the outgoing slip visible while the next one takes its place.
  useLayoutEffect(() => {
    const prior = previous.current
    const next = deck.current
    previous.current = next?.querySelector('.slip') ?? null
    if (
      !next ||
      !prior ||
      !overlay.current ||
      !questions.value?.some((q) => q.key === prior.dataset.question && q.status === 'answered') ||
      reducedMotion()
    )
      return
    const old = prior.cloneNode(true) as HTMLElement
    old.inert = true
    old.classList.add('leaving')
    overlay.current.append(old)
    const animation = old.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translate(18px,-26px) rotate(3deg)' },
      ],
      motion,
    )
    animation.onfinish = () => old.remove()
    return () => {
      animation.cancel()
      old.remove()
    }
  }, [current.key])
  function turn(step: number) {
    setFocus(items[(index + step + items.length) % items.length].key)
  }
  return (
    <section class="attention">
      <h2>
        <Icon name="questions" />
        Questions {!!items.length && <span>{items.length}</span>}
      </h2>
      <div class="deck-stage">
        <div ref={deck} class={'deck' + (items.length > 1 ? ' stacked' : '')}>
          <div class="slip" key={current.key} data-question={current.key}>
            <div class="line">
              {project.value ? (
                <a class="question-key" href={'/q/' + current.key}>
                  {current.key}
                  <Icon name="link" size={14} />
                </a>
              ) : (
                <Project id={current.projectId} part={current.subProject?.name} />
              )}
              {!reply.receipt && !reply.closed && current.blocking && (
                <span class="block" role="img" aria-label="Work blocked">
                  <Icon name="pause" size={16} />
                  <span>Work blocked</span>
                </span>
              )}
              {items.length > 1 && !reply.busy && !reply.closed && (
                <div class="turn">
                  <button aria-label="Previous question" onClick={() => turn(-1)}>
                    <Icon name="prev" size={14} />
                  </button>
                  <a href="/q" aria-label={'Questions, ' + (index + 1) + ' of ' + items.length}>
                    {index + 1} / {items.length}
                  </a>
                  <button aria-label="Next question" onClick={() => turn(1)}>
                    <Icon name="next" size={14} />
                  </button>
                </div>
              )}
            </div>
            {project.value && <PartName item={current} />}
            <h3 ref={heading} tabIndex={-1} aria-live="polite">
              <button disabled={reply.busy || !!reply.closed} onClick={details}>
                {current.question}
              </button>
            </h3>
            <Receipt text={reply.receipt} />
            <QuickReply
              reply={reply}
              item={current}
              details={details}
              pin={() => setFocus(current.key)}
              dismiss={() => setFocus('')}
            />
          </div>
        </div>
        <div ref={overlay} aria-hidden="true" />
      </div>
      <div class="other-questions">
        {items
          .filter((q) => q.key !== current.key)
          .map((q) => (
            <button
              key={q.key}
              disabled={reply.busy}
              onClick={() => {
                setFocus(q.key)
                requestAnimationFrame(() => {
                  const el = deck.current
                  if (el && el.getBoundingClientRect().top < 80) el.scrollIntoView({ block: 'center' })
                  el?.querySelector<HTMLButtonElement>('button[aria-pressed],.answer')?.focus({
                    preventScroll: true,
                  })
                })
              }}
            >
              <span>
                {project.value ? <PartName item={q} /> : <Project id={q.projectId} part={q.subProject?.name} />}
                {q.blocking && <span class="waiting">Work blocked</span>}
                <strong>{q.question}</strong>
              </span>
              <Icon name="down" size={17} />
            </button>
          ))}
      </div>
    </section>
  )
}

export function Board() {
  const phone = useMediaQuery('(max-width: 759px)')
  const wide = useMediaQuery('(min-width: 1080px)')
  const search = boardSearch.value
  const setSearch = (value: string) => {
    boardSearch.value = value
  }
  const [focus, setFocus] = useState('')
  const [sheet, setSheet] = useState('')
  useLayoutEffect(() => setSheet(''), [project.value, subProject.value?.id])
  const moved = lastMove.value
  useEffect(() => {
    if (moved && lastMove.peek() === moved) lastMove.value = null
  }, [moved])
  const sideQuestion = wide && !grouped.value
  const query = search.trim()
  const { tickets: all, visible, related, issues, family, matchesQuestion } = boardContent.value
  const open = openQuestions(related)
  const view = useQuestionView(
    focus,
    questions.value?.find((q) => q.key === focus),
  )
  const pinned = view && matchesQuestion(view) && (view.notice || open.includes(view) || pendingAnswer(view.key))
  const current = pinned ? view : open[0]
  const active = useQuestionView(
    sheet,
    questions.value?.find((q) => q.key === sheet),
  )
  const statuses = new Set(visible.map((t) => t.status))
  const docs = project.value ? family.filter((t) => t.docCount > 0) : []
  const answers = project.value ? related.filter((q) => q.answer) : []
  const history = (docs.length || answers.length) ? <ProjectHistory docs={docs} answers={answers} /> : null
  // Keep the board in the same layout until the answer receipt clears.
  const pinnedClosed = current && current.status !== 'open'
  const sparse = !grouped.value && !query && !tag.value && visible.length + open.length + (pinnedClosed ? 1 : 0) <= 4
  const empty = columnOrder.filter((status) => !statuses.has(status))
  const sections = groups(visible, grouped.value)
  const question = current && (
    <Decisions
      items={open}
      current={current}
      setFocus={setFocus}
      details={() => {
        setFocus(current.key)
        setSheet(current.key)
      }}
    />
  )
  return (
    <div class={project.value ? 'board single' : 'board'}>
      <Filters tickets={all} issues={issues} search={search} setSearch={setSearch}>
        {phone && question}
      </Filters>
      {phone && !grouped.value && statuses.size > 1 && <ColumnLinks tickets={visible} />}
      {!subProject.value && (
        <StandingList
          phone={phone}
          key={project.value}
          tasks={board.value!.standing.filter((t) => !project.value || t.projectId === project.value)}
          all={!project.value}
        />
      )}
      {!visible.length && !current ? (
        <div class="empty board-empty">
          <span class="empty-mark">
            <Icon name={tag.value || query ? 'search' : 'board'} size={32} />
          </span>
          <h2>
            {!boardProjects.value.length
              ? 'No projects'
              : tag.value || query
                ? 'No matching tickets'
                : 'No tickets yet'}
          </h2>
          {tag.value || query ? (
            <button
              class="action"
              onClick={() => {
                tag.value = ''
                setSearch('')
              }}
            >
              Clear filters
            </button>
          ) : (
            !!boardProjects.value.length && (
              <a class="primary" href="/new">
                <Icon name="plus" size={18} />
                New ticket
              </a>
            )
          )}
        </div>
      ) : (
        <div class={grouped.value ? 'workspace grouped' : 'workspace'} data-sparse={sparse || undefined}>
          {!phone && !sideQuestion && question}
          {sections.map((group) => {
            const column = (status: Status, measure = false) => {
              const tickets = group.tickets.filter((t) => t.status === status)
              return tickets.length ? (
                <Column key={status} status={status} tickets={tickets} sparse={sparse} measure={measure} />
              ) : null
            }
            const backlog = column('backlog')
            const todo = column('todo', wide && !!backlog)
            const running = column('in_progress')
            const review = column('review')
            const done = column('done')
            const decisions = sideQuestion && question
            const historyHere = !grouped.value && history
            const finished = (done || historyHere) && (
              <div class="finished">
                {done}
                {historyHere}
              </div>
            )
            const upperRight = (decisions || review) && (
              <div ref={wide && finished ? laneHeight : undefined} class="decisions">
                {decisions}
                {review}
              </div>
            )
            const lanes = [todo || backlog, running, upperRight || finished].filter(Boolean).length
            return (
              <div key={group.label} class={group.label ? 'tag-group' : undefined}>
                {group.label && (
                  <h2 class="group">
                    <Icon name="tag" size={17} />
                    {group.label}
                  </h2>
                )}
                <div class="columns" data-lanes={lanes}>
                  {todo || (wide && backlog)}
                  {running}
                  {upperRight || (wide && finished)}
                  {(!wide || todo) && backlog}
                  {(!wide || upperRight) && finished}
                </div>
              </div>
            )
          })}
          {grouped.value && history}
        </div>
      )}
      {active && (
        <AnswerSheet
          item={active}
          queue={() => openQuestions(boardContent.value.related)}
          open={(next) => {
            setFocus(next.key)
            setSheet(next.key)
          }}
          close={() => {
            if (active.notice) setFocus('')
            setSheet('')
          }}
        />
      )}
      {!!visible.length && !!empty.length && (
        <div class="drop-shelf">
          {empty.map((status) => (
            <Column key={status} status={status} tickets={[]} />
          ))}
        </div>
      )}
    </div>
  )
}

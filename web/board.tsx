import { useState, useRef } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type Question, type TicketSummary, type Status } from '../src/shared/types.ts'
import { board, questions, project, boardProjects, selectProject, tag, grouped, moving, move } from './state.ts'
import { deliveryIssue, filter, groups, tagsOf, place } from './logic.ts'
import { Project, Sheet, Dial } from './common.tsx'
import { AnswerSheet } from './inbox.tsx'
import { ChatRow } from './chat.tsx'
import { Icon } from './icons.tsx'

function ProjectPicker({ close }: { close: () => void }) {
  const choose = (id: string) => {
    selectProject(id)
    window.scrollTo(0, 0)
    close()
  }
  return (
    <Sheet title="Projects" close={close}>
      <button class="row" aria-pressed={!project.value} onClick={() => choose('')}>
        All projects
        <span class="grow" />
        {!project.value && <Icon name="check" />}
      </button>
      {boardProjects.value.map((p) => (
        <div key={p.id}>
          <button class="row" aria-pressed={p.id === project.value} onClick={() => choose(p.id)}>
            <Project id={p.id} />
            <span class="grow" />
            {!!p.counts.in_progress && (
              <span class="line">
                <Dial status="in_progress" />
                {p.counts.in_progress}
              </span>
            )}
            {p.id === project.value && <Icon name="check" />}
          </button>
          <ChatRow item={p} close={close} />
        </div>
      ))}
    </Sheet>
  )
}

interface FilterProps {
  tickets: TicketSummary[]
  review: number
  issues: (TicketSummary | Question)[]
  search: string
  setSearch: (q: string) => void
}

function Filters({ tickets, review, issues, search, setSearch }: FilterProps) {
  const [dialog, setDialog] = useState('')
  const [searching, setSearching] = useState(false)
  const close = () => setDialog('')
  return (
    <header class="filters">
      <button aria-label="Choose project" class="project-menu" onClick={() => setDialog('Projects')}>
        {project.value ? <Project id={project.value} /> : 'All projects'}
        <Icon name="down" />
      </button>
      <div class="grow" />
      {!!review && (
        <button
          class="review-shortcut"
          onClick={() => document.querySelector('.column.review:has(.card)')?.scrollIntoView()}
        >
          <Icon name="review" size={18} />
          Review {review}
        </button>
      )}
      {!!issues.length && (
        <button
          class="issues"
          aria-label={'Delivery issues, ' + issues.length}
          onClick={() => setDialog('Delivery issues')}
        >
          <Icon name="failed" size={18} />
          <span>
            Delivery<span class="wide"> issues</span>
          </span>
          {issues.length}
        </button>
      )}
      <div class="tools">
        <button
          aria-label="Search"
          aria-pressed={searching}
          onClick={() => {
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
      </div>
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
      {dialog === 'Delivery issues' && (
        <Sheet title={dialog} close={close}>
          {issues.map((item) => (
            <a key={item.key} class="issue-link" href={('question' in item ? '/q/' : '/t/') + item.key}>
              <div class="line">
                <Project id={item.projectId} />
                <span class="grow" />
                <span class="failed">{deliveryIssue(item.delivery)}</span>
              </div>
              <h3>{'question' in item ? item.question : item.title}</h3>
            </a>
          ))}
        </Sheet>
      )}
      {dialog === 'Projects' && <ProjectPicker close={close} />}
      {dialog === 'Filter' && (
        <Sheet title={dialog} close={close}>
          <button
            class="row"
            role="switch"
            aria-checked={grouped.value}
            onClick={() => (grouped.value = !grouped.value)}
          >
            Group by tag
            <span class="grow" />
            <i class="switch" />
          </button>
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
                <Icon name="tag" size={16} />
                {name || 'All tags'}
                <span class="grow" />
                {name === tag.value && <Icon name="check" />}
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </header>
  )
}

function Card({ item }: { item: TicketSummary }) {
  const touch = useRef<Touch | null>(null)
  const cover = item.cover
  const issue = deliveryIssue(item.delivery)
  return (
    <article
      class="card"
      onDragEnd={() => document.body.classList.remove('dragging')}
      data-key={item.key}
      draggable
      onDragStart={(e) => {
        if (touch.current) {
          e.preventDefault()
          return
        }
        document.body.classList.add('dragging')
        e.dataTransfer!.setData('application/x-ticket', item.key)
        e.dataTransfer!.effectAllowed = 'move'
      }}
      onTouchCancel={() => (touch.current = null)}
      onTouchStart={(e) => (touch.current = e.touches[0])}
      onTouchEnd={(e) => {
        const a = touch.current,
          b = e.changedTouches[0]
        touch.current = null
        if (a && a.clientX - b.clientX > 65 && Math.abs(a.clientY - b.clientY) < 35) {
          e.preventDefault()
          moving.value = item.key
        }
      }}
    >
      <a class="open-card" draggable={false} href={'/t/' + item.key}>
        {item.status !== 'in_progress' && !project.value && <Project id={item.projectId} />}
        <h3>{item.title}</h3>
        <div class="meta">
          {issue && (
            <span class={item.delivery?.reason ? 'waiting' : 'failed'}>
              <Icon name="failed" size={15} />
              {issue}
            </span>
          )}
          <span>{item.key}</span>
          {item.tags.map((name) => (
            <span class="tag">{name}</span>
          ))}
          {!!item.openQuestions && (
            <span class="waiting">
              <Icon name="questions" size={16} />
              {item.openQuestions}
            </span>
          )}
          {!!item.docCount && (
            <span aria-label={item.docCount + ' docs'}>
              <Icon name="document" size={15} />
              {item.docCount}
            </span>
          )}
          {!!item.commentCount && (
            <span>
              <Icon name="comment" size={15} />
              {item.commentCount}
            </span>
          )}
        </div>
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
      <button class="move" aria-label={'Move ' + item.key} onClick={() => (moving.value = item.key)}>
        <Icon name="move" size={17} />
      </button>
    </article>
  )
}

function Jump({ backlog }: { backlog: number }) {
  const [show, setShow] = useState(false)
  return (
    <>
      <button class="jump" aria-label="Jump to column" onClick={() => setShow(true)}>
        {!!backlog && <span>Backlog {backlog}</span>}
        <Icon name="list" size={18} />
      </button>
      {show && (
        <Sheet title="Jump to column" close={() => setShow(false)}>
          {STATUSES.map((status) => (
            <button
              class="row"
              onClick={() => {
                setShow(false)
                requestAnimationFrame(() => document.querySelector('.column.' + status)?.scrollIntoView())
              }}
            >
              <Dial status={status} />
              {STATUS_LABELS[status]}
            </button>
          ))}
        </Sheet>
      )}
    </>
  )
}

function Column({ status, tickets, backlog }: { status: Status; tickets: TicketSummary[]; backlog: number }) {
  const [hover, setHover] = useState<{ target: string; after: boolean } | null>(null)
  const running = status === 'in_progress' && !project.value
  const byProject = new Map<string, TicketSummary[]>()
  for (const item of tickets) {
    const id = running ? item.projectId : ''
    if (!byProject.has(id)) byProject.set(id, [])
    byProject.get(id)!.push(item)
  }
  return (
    <section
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
        <h2>
          <Dial status={status} />
          {STATUS_LABELS[status]}
          {!!tickets.length && <span>{tickets.length}</span>}
        </h2>
        {!grouped.value && <Jump backlog={status === 'in_progress' ? backlog : 0} />}
      </div>
      {[...byProject]
        .sort((a, b) => b[1].length - a[1].length)
        .map(([id, items]) => (
          <div key={id} class={id ? 'branch' : 'pile'}>
            {id && (
              <button
                class="branch-head"
                onClick={() => {
                  selectProject(id)
                  window.scrollTo(0, 0)
                }}
              >
                <Project id={id} />
                <Icon name="next" size={14} />
              </button>
            )}
            {items.map((item) => (
              <div
                key={item.key}
                class={'slot ' + (hover?.target === item.key ? (hover.after ? 'after' : 'before') : '')}
              >
                <Card item={item} />
              </div>
            ))}
          </div>
        ))}
      {!tickets.length && <div class="vacant">No tickets</div>}
    </section>
  )
}

function Decisions({ items }: { items: Question[] }) {
  const [focus, setFocus] = useState('')
  const [answer, setAnswer] = useState('')
  const current = items.find((item) => item.key === focus) ?? items[0]
  const index = items.indexOf(current)
  const active = questions.value?.find((q) => q.key === answer)
  function turn(step: number) {
    setFocus(items[(index + step + items.length) % items.length].key)
  }
  return (
    <>
      {current && (
        <section class="attention">
          <h2>
            <Icon name="questions" />
            Questions <span>{items.length}</span>
          </h2>
          <div class={'deck' + (items.length > 1 ? ' stacked' : '')}>
            <div class="slip">
              <div class="line">
                <Project id={current.projectId} />
                {current.blocking && (
                  <span class="block">
                    <Icon name="pause" size={16} />
                    Work blocked
                  </span>
                )}
              </div>
              <h3 aria-live="polite" key={current.key}>
                <button onClick={() => setAnswer(current.key)}>{current.question}</button>
              </h3>
              <div class="line">
                <button class="answer" onClick={() => setAnswer(current.key)}>
                  Answer
                  <Icon name="reply" size={16} />
                </button>
                <span class="grow" />
                {items.length > 1 && (
                  <div class="turn">
                    <button aria-label="Previous question" onClick={() => turn(-1)}>
                      <Icon name="prev" size={16} />
                    </button>
                    <span>
                      {index + 1} / {items.length}
                    </span>
                    <button aria-label="Next question" onClick={() => turn(1)}>
                      <Icon name="next" size={16} />
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
          <div class="other-questions">
            {items
              .filter((q) => q !== current)
              .map((q) => (
                <button key={q.key} onClick={() => setAnswer(q.key)}>
                  <span>
                    <Project id={q.projectId} />
                    {q.blocking && <span class="waiting">Work blocked</span>}
                    <strong>{q.question}</strong>
                  </span>
                  <Icon name="reply" size={17} />
                </button>
              ))}
          </div>
        </section>
      )}
      {active && <AnswerSheet item={active} close={() => setAnswer('')} />}
    </>
  )
}

export function Board() {
  const [search, setSearch] = useState('')
  const visibleProjects = new Set(boardProjects.value.map((p) => p.id))
  const all = filter(
    board.value!.tickets.filter((t) => visibleProjects.has(t.projectId)),
    project.value,
    '',
  )
  const query = search.trim().toLowerCase()
  const visible = filter(all, '', tag.value).filter(
    (t) => !query || [t.key, t.title, ...t.tags].some((s) => s.toLowerCase().includes(query)),
  )
  const keys = new Set(visible.map((t) => t.key))
  const related = (questions.value ?? []).filter(
    (q) => (!project.value || q.projectId === project.value) && (!(tag.value || query) || keys.has(q.ticketKey ?? '')),
  )
  const open = related.filter((q) => q.status === 'open').sort((a, b) => Number(b.blocking) - Number(a.blocking))
  const issues = [...visible, ...related].filter((t) => deliveryIssue(t.delivery))
  return (
    <div class={project.value ? 'board single' : 'board'}>
      <Filters
        tickets={all}
        review={visible.filter((t) => t.status === 'review').length}
        issues={issues}
        search={search}
        setSearch={setSearch}
      />
      {!visible.length && !open.length ? (
        <div class="empty">
          <Icon name="board" size={36} />
          {!visibleProjects.size ? 'No projects' : tag.value || query ? 'No matching tickets' : 'No tickets'}
        </div>
      ) : (
        <div class={grouped.value ? 'workspace grouped' : 'workspace'}>
          <Decisions items={open} />
          {groups(visible, grouped.value).map((group) => {
            const backlog = group.tickets.filter((t) => t.status === 'backlog').length
            const column = (status: Status) => (
              <Column backlog={backlog} status={status} tickets={group.tickets.filter((t) => t.status === status)} />
            )
            return (
              <div key={group.label} class={group.label ? 'tag-group' : 'columns'}>
                {group.label && (
                  <h2 class="group">
                    <Icon name="tag" size={17} />
                    {group.label}
                  </h2>
                )}
                {column('in_progress')}
                {column('review')}
                <div class="queue">
                  {column('todo')}
                  {column('backlog')}
                  {column('done')}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

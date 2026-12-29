import { useState, useRef } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type TicketSummary, type Status } from '../src/shared/types.ts'
import { board, chatProject, project, boardProjects, selectProject, tag, grouped, lane, moving, move } from './state.ts'
import { deliveryIssue, filter, groups, tagsOf, place } from './logic.ts'
import { Project, Sheet, Dial } from './common.tsx'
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
            <span class="counts">
              {STATUSES.map((status) => (
                <span aria-label={STATUS_LABELS[status] + ' ' + p.counts[status]}>
                  <Dial status={status} />
                  {p.counts[status]}
                </span>
              ))}
            </span>
            {p.id === project.value && <Icon name="check" />}
          </button>
          <ChatRow item={p} close={close} />
        </div>
      ))}
    </Sheet>
  )
}

function Filters({ tickets }: { tickets: TicketSummary[] }) {
  const waiting = tickets.filter((t) => t.delivery?.reason === 'no_orchestrator')
  const [dialog, setDialog] = useState('')
  const close = () => setDialog('')
  return (
    <header class="filters">
      <button aria-label="Choose project" class="project-menu" onClick={() => setDialog('Projects')}>
        {project.value ? <Project id={project.value} /> : 'All projects'}
        <Icon name="down" />
      </button>
      <div class="grow" />
      {!!waiting.length && (
        <button
          class="blocked"
          onClick={() => {
            if (waiting.every((t) => t.projectId === waiting[0].projectId)) chatProject.value = waiting[0].projectId
            else setDialog('Projects')
          }}
        >
          <Icon name="failed" size={17} />
          {waiting.length} waiting
        </button>
      )}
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
      <button aria-label="Filter" class="filter" onClick={() => setDialog('Filter')}>
        <Icon name="filter" />
        <span>Filter</span>
      </button>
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
      data-key={item.key}
      draggable
      onDragStart={(e) => {
        if (touch.current) {
          e.preventDefault()
          return
        }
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
        <div class="identity">
          <Project id={item.projectId} />
          <span>{item.key}</span>
        </div>
        <h3>{item.title}</h3>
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
        <div class="meta">
          {issue && (
            <span class={item.delivery?.reason ? 'waiting' : 'failed'}>
              <Icon name="failed" size={16} />
              {issue}
            </span>
          )}
          {item.tags.map((name) => (
            <span class="tag">{name}</span>
          ))}
          <span class="grow" />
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
      </a>
      <button class="move" aria-label={'Move ' + item.key} onClick={() => (moving.value = item.key)}>
        <Icon name="move" size={17} />
      </button>
    </article>
  )
}

function Column({ status, tickets }: { status: Status; tickets: TicketSummary[] }) {
  const [hover, setHover] = useState<{ target: string; after: boolean } | null>(null)
  return (
    <section
      class={'column ' + (status === lane.value ? 'current ' : '') + (hover ? 'drop' : '')}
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
        const key = e.dataTransfer?.getData('application/x-ticket')
        if (key && hover && key !== hover.target) move(key, status, place(tickets, key, hover.target, hover.after))
        setHover(null)
      }}
    >
      <h2>
        <Dial status={status} />
        {STATUS_LABELS[status]}
        <span>{tickets.length}</span>
      </h2>
      {tickets.map((item) => (
        <div key={item.key} class={hover?.target === item.key ? (hover.after ? 'after' : 'before') : ''}>
          <Card item={item} />
        </div>
      ))}
      {!tickets.length && <div class="vacant">No tickets</div>}
    </section>
  )
}

export function Board() {
  const visibleProjects = new Set(boardProjects.value.map((p) => p.id))
  const all = filter(
    board.value!.tickets.filter((t) => visibleProjects.has(t.projectId)),
    project.value,
    '',
  )
  const visible = filter(all, '', tag.value)
  return (
    <div class={project.value ? 'board single' : 'board'}>
      <div class="controls">
        <Filters tickets={all} />
        <div class="lanes">
          {STATUSES.map((s) => (
            <button
              aria-pressed={lane.value === s}
              onClick={() => {
                lane.value = s
                window.scrollTo(0, 0)
              }}
            >
              <span>
                <Dial status={s} />
                {visible.filter((t) => t.status === s).length}
              </span>
              {STATUS_LABELS[s]}
            </button>
          ))}
        </div>
      </div>
      {groups(visible, grouped.value).map((group) => (
        <div key={group.label} class={group.label ? 'tag-group' : ''}>
          {group.label && (
            <h2 class="group">
              <Icon name="tag" size={17} />
              {group.label}
            </h2>
          )}
          <div class="columns">
            {STATUSES.map((status) => (
              <Column key={status} status={status} tickets={group.tickets.filter((t) => t.status === status)} />
            ))}
          </div>
        </div>
      ))}
      {grouped.value && !visible.some((t) => t.status === lane.value) && <div class="empty no-groups">No tickets</div>}
    </div>
  )
}

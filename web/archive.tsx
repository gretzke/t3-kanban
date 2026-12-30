import { useState, useRef, useEffect } from 'preact/hooks'
import { STATUS_LABELS, LIMITS, type TicketSummary } from '../src/shared/types.ts'
import { api } from './api.ts'
import {
  act,
  archived,
  archiveQuery,
  board,
  changeArchive,
  loadingArchive,
  loadArchive,
  archiveError,
  projects,
  settings,
} from './state.ts'
import { tagsOf } from './logic.ts'
import { Icon } from './icons.tsx'
import { Project, projectItems, Dial, dateLabel, ProgressMark } from './common.tsx'

function ArchiveSetting() {
  const [busy, setBusy] = useState(false)
  const days = settings.value?.archiveDoneDays
  const choices = [1, 3, 7, 14, 30, 90]
  if (days && !choices.includes(days)) choices.push(days)
  async function save(value: string) {
    setBusy(true)
    await act(async () => {
      settings.value = await api.saveSettings({ archiveDoneDays: Number(value) || null })
    })
    setBusy(false)
  }
  return (
    <label class="age">
      Archive done tickets after
      <select
        aria-label="Archive done tickets after"
        disabled={busy || days === undefined}
        value={days ?? 0}
        onChange={(e) => void save(e.currentTarget.value)}
      >
        {choices.map((n) => (
          <option value={n}>
            {n} {n === 1 ? 'day' : 'days'}
          </option>
        ))}
        <option value="0">Never</option>
      </select>
      <Icon name="down" size={16} />
    </label>
  )
}

function Filters() {
  const [values, setValues] = useState(archiveQuery.value)
  useEffect(() => {
    if (values === archiveQuery.value) return
    const timer = window.setTimeout(() => {
      archiveQuery.value = values
      archived.value = null
      window.scrollTo(0, 0)
      void loadArchive()
    }, 150)
    return () => window.clearTimeout(timer)
  }, [values])
  const tags = tagsOf([...(board.value?.tickets ?? []), ...(archived.value?.items ?? [])])
  return (
    <div class="archive-filters">
      <label class="find">
        <Icon name="search" size={18} />
        <input
          aria-label="Search archive"
          type="search"
          placeholder="Search archive"
          value={values.q ?? ''}
          onInput={(e) => setValues({ ...values, q: e.currentTarget.value })}
        />
      </label>
      <div class="archive-projects">
        <button class="row" aria-pressed={!values.projectId} onClick={() => setValues({ ...values, projectId: '' })}>
          <Icon name="board" size={18} />
          All projects
        </button>
        {projectItems(projects.value, (p) => (
          <button
            key={p.id}
            class="row"
            aria-pressed={p.id === values.projectId}
            onClick={() => setValues({ ...values, projectId: p.id })}
          >
            <Project id={p.id} />
          </button>
        ))}
      </div>
      <label class="archive-project">
        <select
          aria-label="Project"
          value={values.projectId ?? ''}
          onChange={(e) => setValues({ ...values, projectId: e.currentTarget.value })}
        >
          <option value="">All projects</option>
          {projectItems(projects.value, (p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>
        <Icon name="down" size={16} />
      </label>
      <label>
        <Icon name="tag" size={17} />
        <input
          list="archive-tags"
          type="search"
          aria-label="Tag"
          placeholder="All tags"
          value={values.tag ?? ''}
          maxLength={LIMITS.tag}
          onInput={(e) => setValues({ ...values, tag: e.currentTarget.value })}
        />
      </label>
      <datalist id="archive-tags">
        {tags.map((t) => (
          <option value={t} />
        ))}
      </datalist>
    </div>
  )
}

function Entry({ item }: { item: TicketSummary }) {
  const [busy, setBusy] = useState(false)
  return (
    <div class="archive-entry">
      <a href={'/t/' + item.key}>
        <div class="line">
          <Project id={item.projectId} />
          <span class="archive-key">
            {item.key}
            <ProgressMark value={item.progress} />
          </span>
        </div>
        <h3>{item.title}</h3>
        <div class="line">
          {item.status !== 'done' && (
            <>
              <Dial status={item.status} />
              {STATUS_LABELS[item.status]}
            </>
          )}
          <time dateTime={item.archivedAt!}>{dateLabel(item.archivedAt!)}</time>
          {item.tags.map((t) => (
            <span class="tag">{t}</span>
          ))}
        </div>
      </a>
      <button
        class="action restore"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          await changeArchive(item.key, 'restore')
          setBusy(false)
        }}
      >
        Restore
      </button>
    </div>
  )
}

function More() {
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !loadingArchive.value && !archiveError.value) void loadArchive(true)
      },
      { rootMargin: '320px' },
    )
    observer.observe(button.current!)
    return () => observer.disconnect()
  }, [])
  return (
    <button ref={button} class="more" onClick={() => void loadArchive(true)}>
      Load more
    </button>
  )
}

export function Archive() {
  const data = archived.value
  return (
    <article class="page archive">
      <header>
        <h1>Archive</h1>
        <ArchiveSetting />
      </header>
      <Filters />
      <div class="archive-rows">
        {data?.items.map((item) => (
          <Entry key={item.key} item={item} />
        ))}
        {loadingArchive.value ? (
          <div class="loading">Loading…</div>
        ) : (
          !archiveError.value &&
          (data?.more ? (
            <More />
          ) : (
            !data?.items.length && (
              <div class="empty">
                <Icon name="archive" size={32} />
                {Object.values(archiveQuery.value).some(Boolean) ? 'No matching tickets' : 'No archived tickets'}
              </div>
            )
          ))
        )}
      </div>
    </article>
  )
}

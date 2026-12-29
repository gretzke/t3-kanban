import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { LIMITS, STATUS_LABELS, type TicketDetail, type TicketRef, type TicketSummary } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Dial, Sheet } from './common.tsx'
import { draft, postIntent } from './forms.ts'
import { Icon } from './icons.tsx'
import { deliveryIssue, parentChoices } from './logic.ts'
import { act, board, go, moving, projects, questions, refresh } from './state.ts'

export function ParentLink({ parent }: { parent: TicketRef }) {
  return (
    <a class="parent-link" href={'/t/' + parent.key}>
      <Icon name="parts" size={17} />
      {parent.key}
      <span>{parent.title}</span>
    </a>
  )
}

export function ParentPicker({ item, close }: { item: TicketDetail; close: () => void }) {
  const [query, setQuery] = useState('')
  const field = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => field.current?.focus(), [])
  const choices = parentChoices(board.value!.tickets, item, query)
  return (
    <Sheet title="Choose parent" close={close}>
      <div class="parent-picker">
        <input
          ref={field}
          type="search"
          aria-label="Search tickets"
          placeholder="Search tickets"
          value={query}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
        {!choices.length && <h3>No matching tickets</h3>}
        {choices.map((t) => (
          <button
            key={t.key}
            class="row"
            onClick={() => {
              close()
              void act(() => api.edit(item.key, { parentKey: t.key }))
            }}
          >
            <Dial status={t.status} />
            <strong>{t.title}</strong>
            <span>{t.key}</span>
          </button>
        ))}
      </div>
    </Sheet>
  )
}

function PartRow({ item, archived, answerIssue }: { item: TicketSummary; archived: boolean; answerIssue?: string }) {
  const status = STATUS_LABELS[item.status]
  const problem = deliveryIssue(item.delivery) ?? answerIssue
  return (
    <div class={'part-row' + (item.status === 'done' ? ' complete' : '')}>
      {archived ? (
        <span class="part-status" role="img" aria-label={status}>
          <Dial status={item.status} />
        </span>
      ) : (
        <button
          class="part-status"
          title={status}
          aria-label={'Move ' + item.key + ', ' + status}
          onClick={() => (moving.value = { key: item.key })}
        >
          <Dial status={item.status} />
        </button>
      )}
      <a
        href={'/t/' + item.key}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
          history.replaceState({ ...history.state, part: item.key, top: window.scrollY }, '')
        }}
      >
        <strong>{item.title}</strong>
        {item.openQuestions > 0 && (
          <span class="waiting" role="img" aria-label="Open question">
            <Icon name="questions" size={17} />
          </span>
        )}
        {problem && (
          <span class="failed" role="img" aria-label={problem}>
            <Icon name="failed" size={17} />
          </span>
        )}
        <span class="part-key">{item.key}</span>
      </a>
    </div>
  )
}

export function Subtickets({ item }: { item: TicketDetail }) {
  const storage = 'draft:' + item.key
  const buffer = storage + ':next'
  const [adding, setAdding] = useState(false)
  const [data, setData] = useState(() =>
    draft(item.projectId, localStorage.getItem(storage) ?? localStorage.getItem(buffer)),
  )
  const input = useRef<HTMLInputElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const pending = useRef<typeof data | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const list = useRef<HTMLElement>(null)
  const canAdd = !item.archivedAt && !projects.value.find((p) => p.id === item.projectId)?.hidden
  const progress = item.progress
  const more = () => go('/new?parent=' + encodeURIComponent(item.key))
  useLayoutEffect(() => {
    const { part, top, ...rest } = history.state ?? {}
    if (!part) return
    history.replaceState(rest, '')
    window.scrollTo(0, top)
    list.current?.querySelector<HTMLElement>('a[href="/t/' + CSS.escape(part) + '"]')?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    if (adding) input.current?.focus()
  }, [adding])
  function toggle() {
    if (
      !adding &&
      (data.description || data.files.length || data.tags.length || data.tagInput || data.status !== 'todo')
    ) {
      more()
      return
    }
    setAdding(!adding)
    if (adding) add.current?.focus()
  }
  async function create() {
    if (!data.title.trim() || pending.current || !canAdd) return
    // Keep the submitted request intact for retry while the field edits a separate title.
    const queued = localStorage.getItem(storage) ? localStorage.getItem(buffer) : null
    pending.current = draft(item.projectId, queued)
    setData(pending.current)
    setBusy(true)
    setError('')
    if (input.current?.form?.contains(document.activeElement)) input.current.focus()
    const request = data.retry ?? {
      clientId: data.clientId,
      projectId: item.projectId,
      parentKey: item.key,
      title: data.title,
      status: 'todo' as const,
    }
    let submitted = data
    try {
      await postIntent(storage, data, request, api.create, (retry) => {
        submitted = { ...data, retry }
      })
      if (pending.current.title && !localStorage.getItem(storage))
        localStorage.setItem(storage, JSON.stringify(pending.current))
      localStorage.removeItem(buffer)
      void refresh()
    } catch (e) {
      setData(submitted)
      setError((e as Error).message)
    } finally {
      pending.current = null
      setBusy(false)
    }
  }
  if (!progress && !canAdd) return null
  const answerIssues = new Map<string, string>()
  if (progress)
    for (const q of questions.value ?? []) {
      const issue = deliveryIssue(q.delivery)
      if (q.ticketKey && issue) answerIssues.set(q.ticketKey, issue)
    }
  return (
    <section class="parts" ref={list} aria-label="Sub-tickets">
      <div class="parts-head">
        {progress && (
          <h2>
            Sub-tickets{' '}
            <span>
              {progress.done}/{progress.total}
            </span>
          </h2>
        )}
        {canAdd && (
          <button
            class="add-part"
            ref={add}
            aria-label={adding ? 'Close sub-ticket form' : 'Add sub-ticket'}
            aria-expanded={adding}
            onClick={toggle}
            disabled={busy}
          >
            <Icon name={adding ? 'close' : 'plus'} size={18} />
            {!adding && (progress ? 'Add' : 'Add sub-ticket')}
          </button>
        )}
      </div>
      {canAdd && adding && (
        <form
          class="part-form"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <div class="line">
            <Dial status="todo" />
            <input
              ref={input}
              aria-label="Sub-ticket title"
              placeholder="Sub-ticket title"
              maxLength={LIMITS.title}
              value={data.title}
              readOnly={!!data.retry}
              onInput={(e) => {
                const next = { ...data, title: e.currentTarget.value }
                setData(next)
                if (pending.current) pending.current = next
                localStorage.setItem(pending.current ? buffer : storage, JSON.stringify(next))
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !busy) {
                  e.preventDefault()
                  toggle()
                }
                if (e.key === 'Enter' && (e.repeat || e.isComposing || e.keyCode === 229)) e.preventDefault()
              }}
            />
            <button type="button" disabled={busy} aria-label="More fields" title="More fields" onClick={more}>
              <Icon name="more" />
            </button>
            <button
              type="submit"
              class="primary"
              aria-label={error || data.retry ? 'Retry' : 'Create sub-ticket'}
              disabled={busy || !data.title.trim()}
            >
              {error || data.retry ? 'Retry' : <Icon name="send" size={18} />}
            </button>
          </div>
          {error && (
            <div class="error" role="alert">
              {error}
            </div>
          )}
        </form>
      )}
      {item.subtickets.map((t) => (
        <PartRow key={t.key} item={t} answerIssue={answerIssues.get(t.key)} archived={!!item.archivedAt} />
      ))}
    </section>
  )
}

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { LIMITS, STATUS_LABELS, type TicketDetail, type TicketRef, type TicketSummary } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Dial, Sheet } from './common.tsx'
import { signal, type Signal } from '@preact/signals'
import {
  isQueueEntry,
  loadQueue,
  nextPart,
  saveAction,
  syncQueue,
  type QueuedPart,
  type PartQueue,
  type QueueAction,
} from './part-queue.ts'
import { StartLabel } from './start.tsx'
import { draft } from './forms.ts'
import { PriorityMark } from './priority.tsx'
import { Icon } from './icons.tsx'
import { deliveryIssue, parentChoices } from './logic.ts'
import { act, board, go, moving, projects, questions, refresh, ticket, path } from './state.ts'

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
        <span class="part-title">
          <strong>
            <PriorityMark value={item.priority} />
            {item.title}
          </strong>
          <StartLabel item={item} />
        </span>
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

const stores = { shared: localStorage, tab: sessionStorage }
// Reopening a parent during a POST rejoins the same sender. Idle queues live only on the page and in storage.
const sending = new Map<string, Signal<PartQueue>>()

function usePartQueue({ key, projectId }: TicketDetail) {
  const [queue] = useState(() => sending.get(key) ?? signal(loadQueue(stores, key)))
  function save(action: QueueAction) {
    queue.value = saveAction(stores, key, queue.peek(), action)
  }

  async function send() {
    sending.set(key, queue)
    try {
      for (let row = nextPart(queue.peek()); row; row = nextPart(queue.peek())) {
        const { clientId, title } = row
        let child: TicketDetail
        try {
          child = await api.create({ clientId, projectId, parentKey: key, status: 'todo', title })
        } catch (error) {
          save({ type: 'failed', clientId, error: (error as Error).message })
          // Another tab can have removed this title. Then the next one goes out.
          continue
        }
        // Replace the waiting row immediately, even when the board refresh is slow.
        const parent = ticket.peek()
        if (parent?.key === key && child.parent?.key === key && !parent.subtickets.some((t) => t.key === child.key)) {
          const subtickets = [...parent.subtickets, child]
          ticket.value = {
            ...parent,
            subtickets,
            progress: { total: subtickets.length, done: subtickets.filter((t) => t.status === 'done').length },
          }
        }
        save({ type: 'sent', clientId })
      }
    } finally {
      sending.delete(key)
      if (path.peek() === '/t/' + key || path.peek() === '/') void refresh()
    }
  }

  function sendNext() {
    if (!sending.has(key) && nextPart(queue.peek())) void send()
  }

  useEffect(() => {
    function sync() {
      queue.value = syncQueue(stores, key, queue.peek())
      sendNext()
    }
    function onStorage(event: StorageEvent) {
      if (event.key === null || isQueueEntry(key, event.key)) sync()
    }
    sync()
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  function dispatch(action: QueueAction) {
    save(action)
    sendNext()
  }
  return { ...queue.value, dispatch }
}

function WaitingRow({
  row,
  first,
  dispatch,
}: {
  row: QueuedPart
  first: boolean
  dispatch: (action: QueueAction) => void
}) {
  const { clientId, title, state, error } = row
  return (
    <div class="part-row queued">
      <span class="part-status" role="img" aria-label="Todo">
        <Dial status="todo" />
      </span>
      <div class="queued-title">
        <strong>{title}</strong>
        {error && (
          <span class="error" role="alert">
            {error}
          </span>
        )}
      </div>
      {state === 'waiting' ? (
        <span class="part-key" role="status">
          {first ? 'Sending…' : 'Waiting'}
        </span>
      ) : (
        <>
          <button class="retry" disabled={!first} onClick={() => dispatch({ type: 'retry', clientId })}>
            Retry
          </button>
          <button
            class="remove-part"
            aria-label={'Remove ' + title}
            onClick={() => dispatch({ type: 'remove', clientId })}
          >
            <Icon name="close" size={17} />
          </button>
        </>
      )}
    </div>
  )
}

export function Subtickets({ item }: { item: TicketDetail }) {
  const { text, rows, dispatch } = usePartQueue(item)
  const [adding, setAdding] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLElement>(null)
  const canAdd = !item.archivedAt && !projects.value.find((p) => p.id === item.projectId)?.hidden
  const progress = item.progress
  const hasRows = !!progress || rows.length > 0
  function more() {
    if (text.trim()) {
      const storage = 'draft:' + item.key
      const full = draft(item.projectId, localStorage.getItem(storage))
      if (!full.retry) {
        if (full.title && full.title !== text && !confirm('Replace the title in the saved draft?')) return
        localStorage.setItem(storage, JSON.stringify({ ...full, title: text }))
        dispatch({ type: 'write', text: '' })
      }
    }
    go('/new?parent=' + encodeURIComponent(item.key))
  }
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
    setAdding(!adding)
    if (adding) add.current?.focus()
  }
  if (!hasRows && !canAdd) return null
  const answerIssues = new Map<string, string>()
  if (progress)
    for (const q of questions.value ?? []) {
      const issue = deliveryIssue(q.delivery)
      if (q.ticketKey && issue) answerIssues.set(q.ticketKey, issue)
    }
  return (
    <section class="parts" ref={list} aria-label="Sub-tickets">
      <div class="parts-head">
        {hasRows && (
          <h2>
            Sub-tickets{' '}
            {progress && (
              <span>
                {progress.done}/{progress.total}
              </span>
            )}
          </h2>
        )}
        {canAdd && (
          <button
            class="add-part"
            ref={add}
            aria-label={adding ? 'Close sub-ticket form' : 'Add sub-ticket'}
            aria-expanded={adding}
            onClick={toggle}
          >
            <Icon name={adding ? 'close' : 'plus'} size={18} />
            {!adding && (hasRows ? 'Add' : 'Add sub-ticket')}
          </button>
        )}
      </div>
      {canAdd && adding && (
        <form
          class="part-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (canAdd) dispatch({ type: 'enqueue', clientId: crypto.randomUUID() })
            input.current?.focus()
          }}
        >
          <div class="line">
            <Dial status="todo" />
            <input
              ref={input}
              aria-label="Sub-ticket title"
              placeholder="Sub-ticket title"
              maxLength={LIMITS.title}
              value={text}
              onInput={(e) => dispatch({ type: 'write', text: e.currentTarget.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  toggle()
                }
                if (e.key === 'Enter' && (e.repeat || e.isComposing || e.keyCode === 229)) e.preventDefault()
              }}
            />
            <button type="button" aria-label="More fields" title="More fields" onClick={more}>
              <Icon name="more" />
            </button>
            <button type="submit" class="primary" aria-label="Create sub-ticket" disabled={!text.trim()}>
              <Icon name="send" size={18} />
            </button>
          </div>
        </form>
      )}
      {item.subtickets.map((t) => (
        <PartRow key={t.key} item={t} answerIssue={answerIssues.get(t.key)} archived={!!item.archivedAt} />
      ))}
      {rows.map((row, index) => (
        <WaitingRow key={row.clientId} row={row} first={index === 0} dispatch={dispatch} />
      ))}
    </section>
  )
}

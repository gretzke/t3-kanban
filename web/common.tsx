import type { ComponentChildren } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type Status, type Delivery } from '../src/shared/types.ts'
import { chatProject, act, board, ticket, back, moving, move, projects } from './state.ts'
import { deliveryIssue } from './logic.ts'
import { Icon, hasIcon } from './icons.tsx'
import { api } from './api.ts'

export function Sheet({ title, close, children }: { title: string; close: () => void; children: ComponentChildren }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  )
}

const monogramColors = ['blue', 'violet', 'green', 'pink', 'cyan', 'orange', 'red', 'indigo']

function monogramColor(id: string) {
  let hash = 0
  for (const char of id) hash = (Math.imul(31, hash) + char.codePointAt(0)!) >>> 0
  return monogramColors[hash % monogramColors.length]
}

export function Project({ id }: { id: string }) {
  const p = projects.value.find((p) => p.id === id)
  return (
    <span class="project">
      {p?.icon?.kind === 'lucide' && hasIcon(p.icon.name) ? (
        <span class="glyph" data-color={p.icon.color}>
          <Icon name={p.icon.name} size={16} />
        </span>
      ) : (
        <span aria-hidden="true" class="glyph monogram" data-color={monogramColor(id)}>
          {p?.prefix[0] || '?'}
        </span>
      )}
      <span>{p?.label || id}</span>
    </span>
  )
}

export function PageHeader({ title, to, children }: { title: string; to: string; children?: ComponentChildren }) {
  return (
    <header class="page-head">
      <button type="button" aria-label="Back" onClick={() => back(to)}>
        <Icon name="back" />
      </button>
      <h2>{title}</h2>
      {children}
    </header>
  )
}

export function Thread({ url, title }: { url?: string | null; title?: string | null }) {
  if (!url || !/^https?:\/\//i.test(url)) return null
  return (
    <a
      class="action thread"
      aria-label={title || 'Thread'}
      title={title || 'Thread'}
      target="_blank"
      rel="noopener noreferrer"
      href={url}
    >
      <span>{title || 'Thread'}</span>
      <Icon name="link" size={16} />
      <span class="chat-icon">
        <Icon name="comment" size={19} />
      </span>
    </a>
  )
}

export function Dial({ status }: { status: Status }) {
  return (
    <i class={'dial ' + status}>
      {status === 'review' && <Icon name="review" size={19} />}
      {status === 'done' && <Icon name="check" size={14} />}
    </i>
  )
}

export function MoveSheet() {
  const key = moving.value
  if (!key) return null
  const status = board.value?.tickets.find((t) => t.key === key)?.status ?? ticket.value?.status
  return (
    <Sheet title={'Move ' + key} close={() => (moving.value = null)}>
      {STATUSES.map((s) => (
        <button
          class="row"
          aria-pressed={status === s}
          onClick={() => {
            moving.value = null
            if (status !== s) move(key, s)
          }}
        >
          <Dial status={s} />
          {STATUS_LABELS[s]}
          <span class="grow" />
          {status === s && <Icon name="check" />}
        </button>
      ))}
    </Sheet>
  )
}

export function DeliveryState({ item, projectId }: { item?: Delivery | null; projectId?: string }) {
  const issue = deliveryIssue(item)
  if (!item) return null
  if (!issue) {
    if (projectId) return null
    return <div class="delivery">{item.state[0].toUpperCase() + item.state.slice(1)}</div>
  }
  const unclear = item.state === 'uncertain'
  const missing = item.reason === 'no_orchestrator'
  return (
    <div class="delivery error">
      {issue}
      {item.error && <p>{item.error}</p>}
      <div class="actions">
        {missing && projectId ? (
          <button onClick={() => (chatProject.value = projectId)}>Choose chat</button>
        ) : (
          <>
            <button
              onClick={() => {
                if (!unclear || confirm('The message may arrive twice. Send it again?'))
                  void act(() => api.delivery(item.id, 'retry'))
              }}
            >
              {unclear ? 'Send again' : 'Retry'}
            </button>
            {unclear && <button onClick={() => void act(() => api.delivery(item.id, 'resolve'))}>Mark as sent</button>}
          </>
        )}
      </div>
    </div>
  )
}

export function Time({ date }: { date: string }) {
  const time = new Date(date)
  const today = time.toDateString() === new Date().toDateString()
  return (
    <time dateTime={date} title={time.toLocaleString()}>
      {time.toLocaleString('en', {
        ...(today ? {} : { day: 'numeric', month: 'short' }),
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })}
    </time>
  )
}

export function dateLabel(iso: string) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

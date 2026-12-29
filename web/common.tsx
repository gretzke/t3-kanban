import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type Status, type Delivery } from '../src/shared/types.ts'
import { chatProject, act, board, ticket, back, moving, move, projects } from './state.ts'
import { deliveryIssue } from './logic.ts'
import { Icon, hasIcon } from './icons.tsx'
import { api } from './api.ts'

export function Switch({
  label,
  checked,
  onChange,
  disabled,
  inline,
}: {
  label: string
  checked: boolean
  onChange: () => void
  disabled?: boolean
  inline?: boolean
}) {
  return (
    <button
      class={inline ? undefined : 'row'}
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
    >
      {!inline && (
        <>
          {label}
          <span class="grow" />
        </>
      )}
      <i class="switch" />
    </button>
  )
}

// Safari does not focus a button when it is tapped. Remember that opener too.
let pointerOpener: HTMLElement | null = null
document.addEventListener(
  'pointerdown',
  (event) => {
    pointerOpener = (event.target as Element).closest<HTMLElement>('button, a, [tabindex]')
  },
  true,
)
document.addEventListener(
  'keydown',
  () => {
    pointerOpener = null
  },
  true,
)

export function Sheet({ title, close, children }: { title: string; close: () => void; children: ComponentChildren }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current!
    const opener = pointerOpener ?? document.activeElement
    pointerOpener = null
    el.showModal()
    el.focus({ preventScroll: true })
    return () => {
      el.close()
      if (
        opener instanceof HTMLElement &&
        opener !== document.body &&
        opener.isConnected &&
        !opener.matches(':disabled')
      ) {
        opener.focus({ preventScroll: true })
        return
      }
      // A sent answer or a replaced sheet can remove the original opener.
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body || document.querySelector('dialog[open]')) return
        const target =
          document.querySelector<HTMLElement>('.project-menu, .question-row a, .page-head button') ??
          document.querySelector<HTMLElement>('nav a[aria-current], nav .primary')
        target?.focus({ preventScroll: true })
      })
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      aria-label={title}
      onCancel={close}
      onKeyDown={(e) => {
        if (e.key !== 'Tab' || e.defaultPrevented) return
        const controls = Array.from(
          e.currentTarget.querySelectorAll<HTMLElement>(
            'button, a[href], input, textarea, select, summary, [tabindex="0"], video[controls], audio[controls]',
          ),
        ).filter((el) => !el.matches(':disabled') && el.getClientRects().length)
        const first = controls[0],
          last = controls.at(-1)
        if (e.target === e.currentTarget || (e.shiftKey ? e.target === first : e.target === last)) {
          e.preventDefault()
          const target = e.shiftKey ? last : first
          target?.focus()
        }
      }}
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

export function Thread({
  url,
  title,
  compact = false,
}: {
  url?: string | null
  title?: string | null
  compact?: boolean
}) {
  if (!url || !/^https?:\/\//i.test(url)) return null
  return (
    <a
      class={compact ? 'action thread chat-link' : 'action thread'}
      aria-label={compact ? (title ? 'Chat, ' + title : 'Chat') : title || 'Thread'}
      title={title || 'Thread'}
      target="_blank"
      rel="noopener noreferrer"
      href={url}
    >
      <span>{compact ? 'Chat' : title || 'Thread'}</span>
      <Icon name="link" size={16} />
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

// A release over the newly opened sheet must not count as a second tap.
let holding = false
export function holdToMove(key: string) {
  holding = true
  function released(event: TouchEvent) {
    if (event.touches?.length) return
    holding = false
    document.removeEventListener('touchend', released, true)
    document.removeEventListener('touchcancel', released, true)
  }
  document.addEventListener('touchend', released, true)
  document.addEventListener('touchcancel', released, true)
  moving.value = key
}

export function MoveSheet() {
  const key = moving.value
  const pressed = useRef(false)
  if (!key) return null
  const status = board.value?.tickets.find((t) => t.key === key)?.status ?? ticket.value?.status
  return (
    <Sheet title={'Move ' + key} close={() => (moving.value = null)}>
      {STATUSES.map((s) => (
        <button
          class="row"
          aria-pressed={status === s}
          onPointerDown={() => {
            pressed.current = !holding
          }}
          onClick={(event) => {
            if (holding || (event.detail > 0 && !pressed.current)) return
            pressed.current = false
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

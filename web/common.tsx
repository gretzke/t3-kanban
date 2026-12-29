import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef, useMemo } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type Status, type Delivery, type Progress } from '../src/shared/types.ts'
import { chatProject, act, board, ticket, back, moving, move, projects, ticketsByKey } from './state.ts'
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
  // A move changes project counts but leaves the label and icon intact.
  return useMemo(
    () => (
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
    ),
    [id, p?.label, p?.prefix, p?.icon?.kind, p?.icon?.name, p?.icon?.color],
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

export function ProgressMark({ value }: { value: Progress | null }) {
  if (!value) return null
  return (
    <span class="parts-count" role="img" aria-label={value.done + ' of ' + value.total + ' sub-tickets done'}>
      <Icon name="parts" size={16} />
      {value.done}/{value.total}
    </span>
  )
}

export function TicketName({ id }: { id: string }) {
  const parent = ticketsByKey.value.get(id)?.parent
  return (
    <span class="ticket-name">
      {parent && <span>{parent.key} / </span>}
      {id}
    </span>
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
  const request = moving.value
  return request && <MoveOptions key={request.key} id={request.key} held={request.held} />
}

// A release over the newly opened sheet must not count as a second tap.
function MoveOptions({ id: key, held }: { id: string; held?: boolean }) {
  const holding = useRef(!!held)
  const pressed = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    let reset: number | undefined
    function release(event: TouchEvent) {
      if (!holding.current || event.touches?.length) return
      if (event.cancelable) event.preventDefault()
      holding.current = false
    }
    function cancel() {
      window.clearTimeout(reset)
      pressed.current = null
    }
    function up() {
      window.clearTimeout(reset)
      // Safari on a phone can send the click some time after the release.
      if (pressed.current) reset = window.setTimeout(cancel, 700)
    }
    document.addEventListener('touchend', release, { capture: true, passive: false })
    document.addEventListener('touchcancel', release, true)
    document.addEventListener('pointerup', up, true)
    document.addEventListener('pointercancel', cancel, true)
    return () => {
      cancel()
      document.removeEventListener('touchend', release, true)
      document.removeEventListener('touchcancel', release, true)
      document.removeEventListener('pointerup', up, true)
      document.removeEventListener('pointercancel', cancel, true)
    }
  }, [])

  const status = board.value?.tickets.find((t) => t.key === key)?.status ?? ticket.value?.status
  return (
    <Sheet title={'Move ' + key} close={() => (moving.value = null)}>
      {STATUSES.map((s) => (
        <button
          class="row"
          aria-pressed={status === s}
          onPointerDown={(event) => {
            pressed.current = holding.current ? null : event.currentTarget
          }}
          onClick={async (event) => {
            const keyboard = event.detail === 0
            // Chromium can dispatch a native tap after the pointerup task.
            // The opening touch is cancelled in release().
            const tap = event.isTrusted && 'pointerType' in event && event.pointerType === 'touch'
            if (holding.current || (!keyboard && !tap && pressed.current !== event.currentTarget)) return
            moving.value = null
            if (status === s || !(await move(key, s)) || !keyboard) return
            // The original opener can disappear after the move response.
            if (document.activeElement === document.body) {
              document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] .open-card`)?.focus()
            }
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

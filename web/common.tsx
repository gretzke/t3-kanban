import type { ComponentChildren, VNode } from 'preact'
import { useLayoutEffect, useRef, useMemo, useState } from 'preact/hooks'
import {
  STATUSES,
  STATUS_LABELS,
  type Status,
  type Delivery,
  type Progress,
  type Project as ProjectSummary,
  type Question,
  type TicketSummary,
} from '../src/shared/types.ts'
import { projectSheet, act, board, ticket, back, moving, move, projects, ticketsByKey } from './state.ts'
import { chatWait, deliveryIssue, firstWithoutChat, keepOrder, linkedChat } from './logic.ts'
import { Icon, Mark, hasIcon } from './icons.tsx'
import { formatDate } from './dates.ts'
import { api } from './api.ts'
import { draftLink, isWebLink, outsideLink } from './links.ts'

// Match reading and keyboard order to layouts that move interactive sections.
export function useMediaQuery(query: string) {
  const media = useMemo(() => matchMedia(query), [query])
  const [matches, setMatches] = useState(media.matches)
  useLayoutEffect(() => {
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [media])
  return matches
}

export function Switch({
  label,
  checked,
  onChange,
  disabled,
  ariaDisabled,
  describedBy,
  inline,
}: {
  label: string
  checked: boolean
  onChange: () => void
  disabled?: boolean
  ariaDisabled?: boolean
  describedBy?: string
  inline?: boolean
}) {
  return (
    <button
      type="button"
      class={inline ? undefined : 'row'}
      role="switch"
      aria-label={label}
      aria-checked={checked}
      aria-disabled={ariaDisabled || undefined}
      aria-describedby={describedBy}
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

export function Sheet({
  preview = false,
  title,
  close,
  children,
}: {
  preview?: boolean
  title: string
  close: (() => void) | undefined
  children: ComponentChildren
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    // A mouse preview must leave focus and the trigger available.
    if (preview) return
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
          document.querySelector<HTMLElement>('nav [aria-current], nav .primary')
        target?.focus({ preventScroll: true })
      })
    }
  }, [preview])
  return (
    <dialog
      ref={dialog}
      open={preview || undefined}
      tabIndex={-1}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault()
        close?.()
      }}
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
        if (e.target === e.currentTarget) close?.()
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button type="button" aria-label="Close" disabled={!close} onClick={close}>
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

export function Loading() {
  return (
    <div class="loading-page" role="status" aria-label="Loading">
      <Mark size={36} />
    </div>
  )
}

export function StandingLink({ task }: { task: { key: string; name: string } }) {
  return (
    <a class="standing-link" href={'/s/' + task.key}>
      <Icon name="clock" size={17} />
      <span>
        {task.key} {task.name}
      </span>
      <Icon name="next" size={16} />
    </a>
  )
}

export function Project({ id, part }: { id: string; part?: string }) {
  const p = projects.value.find((p) => p.id === id)
  // A move changes project counts but leaves the label and icon intact.
  return useMemo(
    () => (
      <span class="project" data-sub-project={part ? true : undefined}>
        {p?.icon?.kind === 'lucide' && hasIcon(p.icon.name) ? (
          <span class="glyph" data-color={p.icon.color}>
            <Icon name={p.icon.name} size={16} />
          </span>
        ) : (
          <span aria-hidden="true" class="glyph monogram" data-color={monogramColor(id)}>
            {p?.prefix[0] || '?'}
          </span>
        )}
        <span>{p?.label || 'Hidden project'}{part && ' / ' + part}</span>
      </span>
    ),
    [id, part, p?.label, p?.prefix, p?.icon?.kind, p?.icon?.name, p?.icon?.color],
  )
}

// The user or another device can open a project while a list is open. The list takes the new order when it opens again.
export function useKeptOrder(projects: ProjectSummary[]) {
  const order = useRef<string[]>([])
  const kept = keepOrder(projects, order.current)
  const known = new Set(order.current)
  order.current = [...order.current, ...kept.map((p) => p.id).filter((id) => !known.has(id))]
  return kept
}

// One flat list with keys, so that a project keeps its element when it changes its group.
export function projectItems(projects: ProjectSummary[], item: (project: ProjectSummary) => VNode) {
  const others = firstWithoutChat(projects)
  return projects.flatMap((p, i) =>
    i === others ? [<hr key="others" class="project-divider" />, item(p)] : [item(p)],
  )
}

export function PageHeader({
  title,
  to,
  children,
  onBack,
}: {
  title: string
  to: string
  onBack?: () => void
  children?: ComponentChildren
}) {
  return (
    <header class="page-head">
      <button type="button" aria-label="Back" onClick={onBack ?? (() => back(to))}>
        <Icon name="back" />
      </button>
      <h2>{title}</h2>
      {children}
    </header>
  )
}

/** The chat for the item, if it has a link that a browser can open. */
function webChat(item: TicketSummary | Question) {
  const chat = board.value && linkedChat(item, board.value.projects)
  return chat && isWebLink(chat.link) ? { link: chat.link, title: chat.title } : null
}

export function ChatLink({ item, compact = false }: { item: TicketSummary | Question; compact?: boolean }) {
  const chat = webChat(item)
  if (!chat) return null
  const { link, title } = chat
  return (
    <a
      class={compact ? 'action thread chat-link' : 'action thread'}
      aria-label={compact ? (title ? 'Chat, ' + title : 'Chat') : title || 'Thread'}
      title={title || 'Thread'}
      {...outsideLink(link)}
    >
      <span>{compact ? 'Chat' : title || 'Thread'}</span>
      <Icon name="link" size={16} />
    </a>
  )
}

/** Opens the chat with the start of a message about the question in its input. The user writes the rest and sends it. */
export function ChatAbout({ item, onClick }: { item: Question; onClick?: (e: MouseEvent) => void }) {
  const chat = webChat(item)
  if (!chat) return null
  return (
    <a
      class="action chat-about"
      title={chat.title || undefined}
      onClick={onClick}
      {...draftLink(chat.link, 'I want to chat about ' + item.key + ': ')}
    >
      <Icon name="comment" size={17} />
      Chat about this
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
  useLayoutEffect(() => {
    if (!held) return
    let timer: number | undefined
    function ignore(event: MouseEvent) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    function release(event: TouchEvent) {
      if (event.touches?.length || timer !== undefined) return
      timer = window.setTimeout(cleanup, 400)
    }
    function cleanup() {
      window.clearTimeout(timer)
      document.removeEventListener('touchstart', cleanup, true)
      document.removeEventListener('touchend', release, true)
      document.removeEventListener('touchcancel', release, true)
      document.removeEventListener('click', ignore, true)
    }
    // Removing the original card can leave its touch without an end event.
    document.addEventListener('touchstart', cleanup, true)
    document.addEventListener('touchend', release, true)
    document.addEventListener('touchcancel', release, true)
    document.addEventListener('click', ignore, true)
    return cleanup
  }, [held])

  const status = board.value?.tickets.find((t) => t.key === key)?.status ?? ticket.value?.status
  return (
    <Sheet title={'Move ' + key} close={() => (moving.value = null)}>
      {STATUSES.map((s) => (
        <button
          class="row"
          aria-pressed={status === s}
          onClick={async (event) => {
            const keyboard = event.currentTarget.matches(':focus-visible')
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

export function DeliveryState({ item, projectId, subProjectId }: { item?: Delivery | null; projectId?: string; subProjectId?: number }) {
  const issue = deliveryIssue(item)
  if (!item) return null
  if (!issue) {
    if (projectId) return null
    return <div class="delivery">{item.state[0].toUpperCase() + item.state.slice(1)}</div>
  }
  const wait = chatWait(item, projects.value.find((p) => p.id === projectId), subProjectId)
  const unclear = item.state === 'uncertain'
  const missing = item.reason === 'no_orchestrator'
  if (item.reason === 'no_dispatcher') {
    return (
      <div class="delivery error">
        {issue}
        <div class="actions">
          <button onClick={() => void act(() => api.delivery(item.id, 'repair'))}>Start again</button>
        </div>
      </div>
    )
  }
  return (
    <div class={wait ? 'delivery chat-wait' : 'delivery error'}>
      {wait || issue}
      {!wait && item.error && <p>{item.error}</p>}
      {/* Without a receiver a retry is not possible. */}
      {(!missing || projectId) && (
        <div class="actions">
          {missing ? (
            <button onClick={() => (projectSheet.value = { projectId: projectId!, subProjectId })}>Choose chat</button>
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
      )}
    </div>
  )
}

export function Time({ date }: { date: string }) {
  const time = new Date(date)
  const today = time.toDateString() === new Date().toDateString()
  return (
    <time dateTime={date} title={formatDate(time, 'exact')}>
      {formatDate(time, today ? 'time' : 'short')}
    </time>
  )
}

export function dateLabel(iso: string) {
  return formatDate(new Date(iso), 'date')
}

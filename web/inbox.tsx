import {
  answerBody,
  blankAnswer,
  enterAction,
  ignoreRepeat,
  nextQuestion,
  updateAnswer,
  questionView,
  type QuestionView,
  type AnswerAction,
} from './answers.ts'
import { batch } from '@preact/signals'
import { useState, useEffect, useId, useRef, useLayoutEffect } from 'preact/hooks'
import { LIMITS, type Question } from '../src/shared/types.ts'
import {
  act,
  back,
  boardContent,
  boardOf,
  answerDrafts,
  go,
  notices,
  path,
  question,
  questions,
  removeQuestion,
  refresh,
  ticket,
} from './state.ts'
import { api } from './api.ts'
import {
  blocked,
  busy,
  canPush,
  loadPush,
  needsHomeScreen,
  noPush,
  ownHash,
  push,
  removeDevice,
  testPush,
  turnOff,
  turnOn,
} from './push.ts'
import { pushLine } from './push-support.ts'
import { PushSwitch } from './push-switch.tsx'
import { Icon } from './icons.tsx'
import { Gallery } from './media.tsx'
import { deliveryIssue, isBoard, openQuestions, ticketQueue } from './logic.ts'
import { enter } from './motion.ts'
import { moveFocus, touchOnly } from './device.ts'
import { Markdown } from './markdown.ts'
import {
  TicketName,
  Project,
  DeliveryState,
  Time,
  ChatAbout,
  ChatLink,
  PageHeader,
  Sheet,
  StandingLink,
} from './common.tsx'

function Status({ item: q }: { item: Question }) {
  if (deliveryIssue(q.delivery)) return <span class="failed">Delivery issue</span>
  if (q.status !== 'open') return <span>{q.status === 'answered' ? 'Answered' : 'Withdrawn'}</span>
  return q.blocking ? <span class="waiting">Work blocked</span> : null
}

export function Questions() {
  const [split] = useState(() => matchMedia('(min-width: 850px)'))
  const [paneReady, setPaneReady] = useState(split.matches)
  // Mount the desktop preview only once it can be seen.
  useEffect(() => {
    if (paneReady) return
    const reveal = () => setPaneReady(true)
    split.addEventListener('change', reveal)
    return () => split.removeEventListener('change', reveal)
  }, [paneReady])
  const [key, setKey] = useState('')
  const [sheet, setSheet] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const all = questions.value ?? []
  const sorted = [...openQuestions(all), ...all.filter((q) => q.status !== 'open')]
  const queue = () => openQuestions(questions.value ?? [])
  const active =
    useQuestionView(paneReady ? key : '', paneReady ? sorted.find((q) => q.key === key) : undefined) ?? sorted[0]
  const dialog = useQuestionView(
    sheet,
    sorted.find((q) => q.key === sheet),
  )
  useEffect(() => {
    if (active && active.key !== key) setKey(active.key)
  }, [active?.key])
  return (
    <article class="page inbox">
      <header>
        <h1 ref={heading} tabIndex={-1}>
          Questions
        </h1>
      </header>
      <div class="question-browser">
        <div>
          {sorted.map((q) => (
            <div
              class={'question-row ' + (q.blocking && q.status === 'open' ? 'urgent' : '')}
              key={q.key}
              data-active={active.key === q.key}
            >
              <a
                href={'/q/' + q.key}
                onClick={(e) => {
                  if (split.matches && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                    e.preventDefault()
                    setKey(q.key)
                  }
                }}
              >
                <div class="line">
                  <Project id={q.projectId} part={q.subProject?.name} />
                  {q.key}
                  <span class="grow" />
                  <Status item={q} />
                </div>
                <h3>{q.question}</h3>
                {q.answer && (
                  <div class="given">
                    <Icon name="reply" size={15} />
                    {q.answer.text}
                  </div>
                )}
              </a>
              {q.status === 'open' && (
                <button class="answer" onClick={() => setSheet(q.key)}>
                  Answer
                </button>
              )}
            </div>
          ))}
        </div>
        {active && paneReady && (
          <aside key={active.key} class="decision-pane">
            <Answer
              item={active}
              flow={{
                view: 'pane',
                queue,
                open: (next) => setKey(next.key),
                done: () => moveFocus(heading.current),
              }}
            />
          </aside>
        )}
      </div>
      {questions.value?.length === 0 && (
        <div class="empty">
          <Icon name="questions" size={36} />
          No questions
        </div>
      )}
      {dialog && (
        <AnswerSheet
          item={dialog}
          queue={queue}
          open={(next) => {
            // The pane can wait behind the sheet after the window got narrow.
            if (key === dialog.key) setKey(next.key)
            setSheet(next.key)
          }}
          close={() => setSheet('')}
        />
      )}
    </article>
  )
}

// Keep drafts in memory across route changes, sheet dismissal and pane switches.
function change(key: string, action: AnswerAction) {
  answerDrafts.value = updateAnswer(answerDrafts.peek(), key, action)
}

export function useQuestionView(key: string, item?: Question) {
  const previous = useRef<QuestionView | undefined>(undefined)
  const draft = key ? answerDrafts.value.get(key) : undefined
  const prior = previous.current?.key === key ? previous.current : undefined
  const view = questionView(prior, item, draft)
  previous.current = view
  useLayoutEffect(() => {
    if (view?.notice && draft && !draft.sending && !draft.receipt) change(key, { type: 'clear' })
  }, [key, view?.notice, draft])
  return view
}

export function pendingAnswer(key: string) {
  const draft = answerDrafts.value.get(key)
  return draft?.sending || !!draft?.receipt
}

/** The view shows the form of the question, also while an answer is on its way. */
function isOpen(q: QuestionView) {
  return !q.notice && (pendingAnswer(q.key) || q.status === 'open')
}

export interface AnswerFlow {
  /** The view that sends. Only the same view takes the arrival. */
  view: 'pane' | 'sheet' | 'page' | 'slip'
  /** The open questions of the list that the user sees, read from the signals at the moment of the call. */
  queue: () => Question[]
  open: (next: Question) => void
  /** After the receipt of the last answer, if the view that sent it is still there. */
  done?: () => void
}

// The question that opens by itself after an answer. Its view takes this once.
let arrival: { key: string; view: AnswerFlow['view']; at: number } | null = null

function takeArrival(key: string, view: AnswerFlow['view']) {
  if (arrival?.key !== key || arrival.view !== view) return null
  const { at } = arrival
  arrival = null
  return at
}

async function submit(item: Question, flow: AnswerFlow, isShown: () => boolean, onReceipt: () => void) {
  const key = item.key
  const body = answerBody(answerDrafts.peek().get(key) ?? blankAnswer)
  if (!body || item.status !== 'open') return
  const before = flow.queue()
  change(key, { type: 'send' })
  let result: Question
  try {
    result = await api.answer(key, body)
  } catch (e) {
    change(key, { type: 'failed', message: (e as Error).message || 'Answer could not be sent' })
    return
  }
  // The other views have their list already.
  if (flow.view === 'page' && !questions.value) {
    // Not through the requests of the page, because an event can supersede that load.
    const list = await api.questions().catch(() => null)
    questions.value ??= list
  }
  const text = result.answer?.text ?? (body.option != null ? item.options[body.option] : body.text!)
  if (questions.value) questions.value = questions.value.map((q) => (q.key === key ? result : q))
  if (question.value?.key === key) question.value = result
  const detail = ticket.value
  if (detail?.questions.some((q) => q.key === key))
    ticket.value = { ...detail, questions: detail.questions.map((q) => (q.key === key ? result : q)) }
  const open = isShown() ? flow.queue().filter((q) => !pendingAnswer(q.key)) : []
  const next = nextQuestion(before, open, key)
  if (next) {
    batch(() => {
      change(key, { type: 'sent', text })
      change(key, { type: 'clear' })
    })
    arrival = { key: next.key, view: flow.view, at: performance.now() }
    const page = path.value
    flow.open(next)
    // A new page refreshes itself.
    if (path.value === page) void refresh()
    return
  }
  if (isShown()) onReceipt()
  change(key, { type: 'sent', text })
  void refresh()
  window.setTimeout(() => change(key, { type: 'clear' }), 1050)
}

const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']

export function useAnswer(item: QuestionView, flow: AnswerFlow) {
  const draft = answerDrafts.value.get(item.key)
  const { selected, text, sending, error, receipt } = draft ?? blankAnswer
  // A list can prune the draft before this view receives the closure. Explicit edits,
  // including clearing the field, still replace the text kept for the notice.
  const last = useRef({ key: item.key, text })
  if (last.current.key !== item.key || draft) last.current = { key: item.key, text }
  // Another view of the same question shows the same receipt, but only the one that sent it goes on.
  const confirmed = useRef(false)
  useLayoutEffect(() => {
    if (receipt || !confirmed.current) return
    confirmed.current = false
    flow.done?.()
  }, [receipt])
  const shown = useRef('')
  const arrivedAt = useRef<number | null>(null)
  const touched = useRef(false)
  const guarded = useRef(false)
  useLayoutEffect(() => {
    shown.current = item.key
    arrivedAt.current = takeArrival(item.key, flow.view)
    touched.current = false
    guarded.current = arrivedAt.current !== null
    // Safari gives a tap the time when the page handles it. The second step lets a busy page handle old taps first.
    let timer = window.setTimeout(() => {
      timer = window.setTimeout(() => {
        guarded.current = false
      }, 50)
    }, 450)
    return () => {
      shown.current = ''
      window.clearTimeout(timer)
    }
  }, [item.key])
  const busy = sending || !!receipt
  const send = () =>
    void submit(
      item,
      flow,
      () => shown.current === item.key,
      () => {
        confirmed.current = true
      },
    )
  const touch = () => {
    touched.current = true
  }
  // The time of the click, because a busy page handles it late.
  const isSecondTap = (e: MouseEvent) =>
    arrivedAt.current !== null && (guarded.current || e.timeStamp - arrivedAt.current < 500)
  return {
    selected,
    text,
    busy,
    error,
    receipt,
    closed: item.notice && { ...item.notice, text: item.notice.text || last.current.text },
    select: (index: number | null) => change(item.key, { type: 'select', index }),
    write: (text: string) => {
      last.current.text = text
      change(item.key, { type: 'write', text })
    },
    /** The question opened by itself after an answer. For layout effects after this hook. */
    arrived: () => arrivedAt.current !== null,
    // The second Enter or tap of a fast pair must not answer the question that just opened.
    enter: () => {
      if (arrivedAt.current === null || touched.current) send()
    },
    click: (e: MouseEvent) => {
      if (!isSecondTap(e)) send()
    },
    /** For the link to the chat, which can take the place of the button under the finger. */
    chat: (e: MouseEvent) => {
      if (isSecondTap(e)) e.preventDefault()
    },
    touches: {
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key !== 'Enter' && !MODIFIERS.includes(e.key)) touch()
      },
      onInput: touch,
      onPointerDown: touch,
    },
  }
}

function ClosedAnswer({ notice }: { notice: NonNullable<QuestionView['notice']> }) {
  return (
    <div role="alert" class="closed-answer">
      <strong>{notice.message}</strong>
      {notice.text && <p>{notice.text}</p>}
    </div>
  )
}

export function Receipt({ text }: { text: string }) {
  return (
    <div class="answer-status" role="status">
      {text && (
        <div class="receipt">
          <Icon name="check" size={22} />
          <span>{text}</span>
        </div>
      )}
    </div>
  )
}

export function choices(item: Question) {
  return item.options
    .map((text, index) => ({ text, index, recommended: item.recommended === index }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended))
}

export function AnswerSheet({
  item,
  close,
  ...list
}: { item: QuestionView; close: () => void } & Pick<AnswerFlow, 'queue' | 'open'>) {
  return (
    <Sheet title={item.key} close={close}>
      <Answer key={item.key} item={item} flow={{ ...list, view: 'sheet', done: close }} />
    </Sheet>
  )
}

/**
 * The list that the user came from, and its page if one is there to return to. A push can open a question that is not
 * in the list of the page before it.
 */
function origin(q: Question) {
  const { from, all: everywhere }: { from?: string; all?: boolean } = history.state ?? {}
  const all = questions.value ?? []
  if (everywhere) return { queue: openQuestions(all) }
  const { related } = boardContent.value
  if (isBoard(from) && related.some((r) => r.key === q.key)) return { from, queue: openQuestions(related) }
  if (q.ticketKey && from === '/t/' + q.ticketKey) return { from, queue: ticketQueue(all, q.ticketKey) }
  return { from: from === '/q' ? from : undefined, queue: openQuestions(all) }
}

function pageFlow(q: Question): AnswerFlow {
  return {
    view: 'page',
    queue: () => origin(q).queue,
    open: (next) => {
      question.value = next
      // A later question can be in the list of the page before. It must not narrow the list then.
      if (!origin(q).from) history.replaceState({ ...history.state, all: true }, '')
      go('/q/' + next.key, true)
    },
    done: () => {
      const { from } = origin(q)
      if (from) back(from)
      else go('/q', true)
    },
  }
}

export function QuestionPage({ item: q }: { item: QuestionView }) {
  return (
    <article class="page question-page">
      <PageHeader title={q.key} to={boardOf(q)}>
        {!isOpen(q) && <ChatLink item={q} />}
        {!(q.notice && q.status === 'open') && (
          <button aria-label="Delete question" onClick={() => removeQuestion(q.key)}>
            <Icon name="trash" />
          </button>
        )}
      </PageHeader>
      <Answer item={q} flow={pageFlow(q)} />
    </article>
  )
}

export function Recommended() {
  return (
    <span class="recommended" role="img" aria-label="Recommended">
      <Icon name="star" size={14} />
    </span>
  )
}

function Answer({ item: q, flow }: { item: QuestionView; flow: AnswerFlow }) {
  const reply = useAnswer(q, flow)
  const { selected, text, busy, error, receipt, closed, select, write } = reply
  const pane = flow.view === 'pane'
  const page = flow.view === 'page'
  const id = useId()
  const body = useRef<HTMLDivElement>(null)
  const prompt = useRef<HTMLDivElement>(null)
  const form = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (!reply.arrived()) return
    // On a phone the keyboard would cover the question.
    const target = touchOnly() ? heading.current : field.current ?? heading.current
    moveFocus(target, body.current!.closest('dialog, .decision-pane, .question-page'))
    for (const part of [prompt.current, form.current]) {
      if (part) enter(part, { opacity: 0, transform: 'translateX(24px)' })
    }
  }, [])
  const open = isOpen(q)
  const actions = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bar = actions.current
    if (!bar || !page) return
    const style = document.documentElement.style
    const measure = () => style.setProperty('--answer-height', bar.offsetHeight + 'px')
    const observer = new ResizeObserver(measure)
    observer.observe(bar, { box: 'border-box' })
    measure()
    return () => {
      observer.disconnect()
      style.removeProperty('--answer-height')
    }
  }, [open, !!receipt])

  return (
    <div ref={body} class={'content answer-body' + (receipt ? ' sent' : '')} {...reply.touches}>
      {receipt && <h1>{q.question}</h1>}
      <Receipt text={receipt} />
      {!receipt && (
        <>
          <div class="answer-scroll">
            <div ref={prompt} class="prompt">
              <div class="line">
                <Project id={q.projectId} part={q.subProject?.name} />
                {q.ticketKey && (
                  <a class="action" href={'/t/' + q.ticketKey}>
                    <TicketName id={q.ticketKey} />
                  </a>
                )}
                {page && !open && <ChatLink compact item={q} />}
                <span class="grow" />
                {pane ? !open && <ChatLink item={q} /> : !closed && <Status item={q} />}
              </div>
              {q.standing && <StandingLink task={q.standing} />}
              <h1 ref={heading} id={id + '-question'} tabIndex={-1}>
                {pane && !closed ? (
                  <a href={'/q/' + q.key}>
                    {q.question} <Icon name="link" size={18} />
                  </a>
                ) : (
                  q.question
                )}
              </h1>
              <Markdown text={q.context} />
              <Gallery files={q.media} />
            </div>
            <div ref={form} class="reply-form">
              {closed && <ClosedAnswer notice={closed} />}
              <div class="options">
                {choices(q).map(({ text: option, index: i }) => (
                  <button
                    class={option.length > 52 ? 'long' : ''}
                    disabled={!open || busy}
                    aria-pressed={(open ? selected : q.answer?.option) === i}
                    onClick={() => select(selected === i ? null : i)}
                  >
                    <i />
                    <strong>
                      {q.recommended === i && <Recommended />}
                      {option}
                    </strong>
                  </button>
                ))}
              </div>
              {open && (q.thread || q.standing) && (
                <textarea
                  ref={field}
                  id={id + '-answer'}
                  aria-label="Your answer"
                  aria-labelledby={id + '-question ' + id + '-answer'}
                  class={selected === null ? undefined : 'inactive-answer'}
                  onClick={() => {
                    if (selected !== null) select(null)
                  }}
                  placeholder="Your answer"
                  rows={2}
                  maxLength={LIMITS.answer}
                  value={text}
                  onInput={(e) => write(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    const action = enterAction(e, touchOnly())
                    if (action === 'default') return
                    e.preventDefault()
                    if (action === 'send') reply.enter()
                  }}
                  readOnly={busy}
                />
              )}
              {!open && (
                <>
                  {q.answer && (
                    <>
                      <h2>{q.answer.isPassedOn ? 'Your answer in T3 Code' : 'Your answer'}</h2>
                      <Markdown text={q.answer.text} />
                    </>
                  )}
                  {q.withdrawReason && <p>{q.withdrawReason}</p>}
                  <DeliveryState item={q.delivery} />
                </>
              )}
            </div>
          </div>
          {open && (
            <div ref={actions} class="answer-actions">
              {error && (
                <div class="error" role="alert">
                  {error}
                </div>
              )}
              <ChatAbout item={q} onClick={reply.chat} />
              <button
                class="primary confirm"
                disabled={selected === null && !text.trim()}
                aria-disabled={busy || undefined}
                onKeyDown={ignoreRepeat}
                onClick={reply.click}
              >
                {error ? 'Retry' : 'Send answer'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Push() {
  const { available, subscriptions = [] } = push.value ?? {}
  const own = subscriptions.find((device) => device.endpointHash === ownHash.value)
  const others = subscriptions.filter((device) => device !== own)
  const line = pushLine({
    needsHomeScreen,
    available,
    canPush: canPush.value,
    noPush: noPush.value,
    blocked: blocked.value,
    own: !!own,
  })
  // Each change of a device also loads the notifications again.
  useEffect(() => void loadPush(), [notices.value])
  useEffect(() => void testPush(), [push.value, canPush.value])
  return (
    <section class="push" aria-label="Push notifications">
      {line === 'hint' && (
        <div class="line">
          <Icon name="bell" size={18} />
          <strong>Push</strong>
          <span class="grow" />
          <span class="hint">Add to Home Screen to turn on push</span>
        </div>
      )}
      {line && line !== 'hint' && (
        <div class={line === 'gray' ? 'line no-push' : 'line'}>
          <Icon name="bell" size={18} />
          <strong>Push</strong>
          <span class="grow" />
          {line === 'blocked' ? (
            <span class="blocked">Blocked in the system settings</span>
          ) : (
            <PushSwitch
              checked={!!own}
              busy={busy.value}
              reason={line === 'gray' ? 'This browser does not support push notifications' : undefined}
              onChange={() => void (own ? turnOff(own.endpointHash) : turnOn())}
            />
          )}
        </div>
      )}
      {own?.lastError && <div class="error">{own.lastError}</div>}
      {others.map((device) => (
        <div class="line device" key={device.endpointHash}>
          <Icon name="device" size={18} />
          <div class="grow">
            {device.label}
            {device.lastError && <div class="error">{device.lastError}</div>}
          </div>
          <button
            aria-label={'Remove ' + device.label}
            onClick={() => {
              if (confirm('Remove ' + device.label + '?')) void act(() => removeDevice(device.endpointHash))
            }}
          >
            <Icon name="close" size={17} />
          </button>
        </div>
      ))}
    </section>
  )
}

export function Notifications() {
  const items = notices.value ?? []
  const unread = items.filter((n) => !n.readAt)
  const read = items.filter((n) => n.readAt)
  return (
    <article class="page inbox notifications">
      <header>
        <h1>Notifications</h1>
        {!!notices.value?.length && (
          <div class="actions">
            {!!unread.length && (
              <button aria-label="Mark all as read" onClick={() => void act(() => api.read())}>
                <span class="wide">Mark all as read</span>
                <span class="compact">Read all</span>
              </button>
            )}
            <button
              aria-label="Clear all notifications"
              title="Clear all notifications"
              onClick={() => {
                if (confirm('Clear all notifications?')) void act(() => api.clear())
              }}
            >
              <span class="wide">Clear all</span>
              <span class="compact">
                <Icon name="trash" size={17} />
              </span>
            </button>
          </div>
        )}
      </header>
      <Push />
      <div class="streams">
        {[unread, read].map(
          (list, i) =>
            list.length > 0 && (
              <section class="stream">
                <h2>
                  {i === 0 ? 'Unread' : 'Read'}
                  <span>{list.length}</span>
                </h2>
                {list.map((n) => (
                  <div class={'notice ' + (!n.readAt ? 'unread' : '')} key={n.id}>
                    <a
                      href={n.standingKey ? '/s/' + n.standingKey : n.questionKey ? '/q/' + n.questionKey : '/t/' + n.ticketKey}
                      onClick={() => {
                        if (!n.readAt) void act(() => api.read(n.id))
                      }}
                    >
                      <span class={'event ' + n.kind}>
                        <Icon name={n.kind === 'review' ? 'review' : n.kind === 'question' ? 'questions' : 'failed'} />
                      </span>
                      <div class="line">
                        <Project id={n.projectId} part={n.subProject?.name} />
                        {n.questionKey ? <span>{n.questionKey}</span> : n.ticketKey && <TicketName id={n.ticketKey} />}
                        <Time date={n.createdAt} />
                      </div>
                      <h3>{n.title.replace((n.questionKey || n.ticketKey) + ' ', '')}</h3>
                      {n.kind !== 'question' && <div class={n.kind === 'review' ? '' : 'failed'}>{n.body}</div>}
                    </a>
                    <button aria-label="Delete notification" onClick={() => void act(() => api.clear(n.id))}>
                      <Icon name="close" size={17} />
                    </button>
                  </div>
                ))}
              </section>
            ),
        )}
      </div>
      {notices.value?.length === 0 && (
        <div class="empty">
          <Icon name="bell" size={36} />
          No notifications
        </div>
      )}
    </article>
  )
}

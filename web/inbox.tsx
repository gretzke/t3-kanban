import { answerBody, blankAnswer, updateAnswer, questionView, type QuestionView, type AnswerAction } from './answers.ts'
import { useState, useEffect, useRef, useLayoutEffect } from 'preact/hooks'
import { LIMITS, type Question } from '../src/shared/types.ts'
import { act, drafts, notices, question, questions, removeQuestion, refresh, ticket } from './state.ts'
import { api } from './api.ts'
import {
  blocked,
  busy,
  canPush,
  loadPush,
  needsHomeScreen,
  ownHash,
  push,
  removeDevice,
  turnOff,
  turnOn,
} from './push.ts'
import { Icon } from './icons.tsx'
import { Gallery } from './media.tsx'
import { deliveryIssue } from './logic.ts'
import { Markdown } from './markdown.ts'
import { TicketName, Project, DeliveryState, Time, Thread, PageHeader, Sheet, Switch, StandingLink } from './common.tsx'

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
  const priority = (q: Question) => (q.status === 'open' ? (q.blocking ? 2 : 1) : 0)
  const sorted = questions.value?.slice().sort((a, b) => priority(b) - priority(a)) ?? []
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
        <h1>Questions</h1>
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
                  <Project id={q.projectId} />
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
                  <Icon name="reply" size={16} />
                </button>
              )}
            </div>
          ))}
        </div>
        {active && paneReady && (
          <aside key={active.key} class="decision-pane">
            <Answer item={active} pane />
          </aside>
        )}
      </div>
      {questions.value?.length === 0 && (
        <div class="empty">
          <Icon name="questions" size={36} />
          No questions
        </div>
      )}
      {dialog && <AnswerSheet item={dialog} close={() => setSheet('')} />}
    </article>
  )
}

// Keep drafts in memory across route changes, sheet dismissal and pane switches.
function change(key: string, action: AnswerAction) {
  drafts.value = updateAnswer(drafts.peek(), key, action)
}

export function useQuestionView(key: string, item?: Question) {
  const previous = useRef<QuestionView | undefined>(undefined)
  const draft = key ? drafts.value.get(key) : undefined
  const prior = previous.current?.key === key ? previous.current : undefined
  const view = questionView(prior, item, draft)
  previous.current = view
  useLayoutEffect(() => {
    if (view?.notice && draft && !draft.sending && !draft.receipt) change(key, { type: 'clear' })
  }, [key, view?.notice, draft])
  return view
}

export function pendingAnswer(key: string) {
  const draft = drafts.value.get(key)
  return draft?.sending || !!draft?.receipt
}

async function submit(item: Question) {
  const key = item.key
  const body = answerBody(drafts.peek().get(key) ?? blankAnswer)
  if (!body || item.status !== 'open') return
  change(key, { type: 'send' })
  let result: Question
  try {
    result = await api.answer(key, body)
  } catch (e) {
    change(key, { type: 'failed', message: (e as Error).message || 'Answer could not be sent' })
    return
  }
  const text = result.answer?.text ?? (body.option != null ? item.options[body.option] : body.text!)
  change(key, { type: 'sent', text })
  if (questions.value) questions.value = questions.value.map((q) => (q.key === key ? result : q))
  if (question.value?.key === key) question.value = result
  const detail = ticket.value
  if (detail?.questions.some((q) => q.key === key))
    ticket.value = { ...detail, questions: detail.questions.map((q) => (q.key === key ? result : q)) }
  void refresh()
  window.setTimeout(() => change(key, { type: 'clear' }), 1050)
}

export function useAnswer(item: QuestionView, close?: () => void) {
  const draft = drafts.value.get(item.key)
  const { selected, text, sending, error, receipt } = draft ?? blankAnswer
  // A list can prune the draft before this view receives the closure. Explicit edits,
  // including clearing the field, still replace the text kept for the notice.
  const last = useRef({ key: item.key, text })
  if (last.current.key !== item.key || draft) last.current = { key: item.key, text }
  const confirmed = useRef(false)
  useLayoutEffect(() => {
    if (confirmed.current && !receipt) close?.()
    confirmed.current = !!receipt
  }, [receipt])
  const busy = sending || !!receipt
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
    send: () => submit(item),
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

export function AnswerSheet({ item, close }: { item: QuestionView; close: () => void }) {
  return (
    <Sheet title={item.key} close={close}>
      <Answer key={item.key} item={item} close={close} />
    </Sheet>
  )
}

export function QuestionPage({ item: q }: { item: QuestionView }) {
  return (
    <article class="page question-page">
      <PageHeader title={q.key} to="/q">
        <Thread url={q.thread?.link} title={q.thread?.title} />
        {!(q.notice && q.status === 'open') && (
          <button aria-label="Delete question" onClick={() => removeQuestion(q.key)}>
            <Icon name="trash" />
          </button>
        )}
      </PageHeader>
      <Answer item={q} />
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

function Answer({ item: q, close, pane }: { item: QuestionView; close?: () => void; pane?: boolean }) {
  const { selected, text, busy, error, receipt, closed, select, write, send } = useAnswer(q, close)
  const open = !closed && (busy || q.status === 'open')
  const actions = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bar = actions.current
    if (!bar || pane || close) return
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
    <div class={'content answer-body' + (receipt ? ' sent' : '')}>
      {receipt && <h1>{q.question}</h1>}
      <Receipt text={receipt} />
      {!receipt && (
        <>
          <div class="answer-scroll">
            <div class="prompt">
              <div class="line">
                <Project id={q.projectId} />
                {q.ticketKey && (
                  <a class="action" href={'/t/' + q.ticketKey}>
                    <TicketName id={q.ticketKey} />
                  </a>
                )}
                {!pane && !close && <Thread compact url={q.thread?.link} title={q.thread?.title} />}
                <span class="grow" />
                {pane ? <Thread url={q.thread?.link} title={q.thread?.title} /> : !closed && <Status item={q} />}
              </div>
              {q.standing && <StandingLink task={q.standing} />}
              <h1>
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
            <div class="reply-form">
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
              {open ? (
                <textarea
                  aria-label="Your answer"
                  class={selected === null ? undefined : 'inactive-answer'}
                  onClick={() => {
                    if (selected !== null) select(null)
                  }}
                  placeholder="Your answer"
                  rows={2}
                  maxLength={LIMITS.answer}
                  value={text}
                  onInput={(e) => write(e.currentTarget.value)}
                  disabled={busy}
                />
              ) : (
                <>
                  {q.answer && (
                    <>
                      <h2>Your answer</h2>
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
              <button
                class="primary confirm"
                disabled={busy || (selected === null && !text.trim())}
                onClick={() => void send()}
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
  const [testing, setTesting] = useState(false)
  const { available, subscriptions = [] } = push.value ?? {}
  const own = subscriptions.find((device) => device.endpointHash === ownHash.value)
  const others = subscriptions.filter((device) => device !== own)
  // Each change of a device also loads the notifications again.
  useEffect(() => void loadPush(), [notices.value])
  return (
    <section class="push" aria-label="Push notifications">
      {needsHomeScreen && (
        <div class="line">
          <Icon name="bell" size={18} />
          <strong>Push</strong>
          <span class="grow" />
          <span class="hint">Add to Home Screen to turn on push</span>
        </div>
      )}
      {available && canPush.value && (
        <div class="line">
          <Icon name="bell" size={18} />
          <strong>Push</strong>
          <span class="grow" />
          {own && (
            <button
              class="action"
              disabled={busy.value || testing}
              onClick={async () => {
                setTesting(true)
                await act(() => api.testPush(own.endpointHash))
                setTesting(false)
              }}
            >
              {testing ? 'Sending…' : 'Send test'}
            </button>
          )}
          {blocked.value && !own ? (
            <span class="blocked">Blocked in the system settings</span>
          ) : (
            <Switch
              inline
              label="Push"
              checked={!!own}
              disabled={busy.value || testing}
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
                        <Project id={n.projectId} />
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

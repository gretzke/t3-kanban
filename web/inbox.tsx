import { useState, useEffect } from 'preact/hooks'
import { LIMITS, type Question, type AnswerBody } from '../src/shared/types.ts'
import { act, notices, question, questions, remove } from './state.ts'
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
import { Project, DeliveryState, Time, Thread, PageHeader, Sheet } from './common.tsx'

function Status({ item: q }: { item: Question }) {
  if (deliveryIssue(q.delivery)) return <span class="failed">Delivery issue</span>
  if (q.status !== 'open') return <span>{q.status === 'answered' ? 'Answered' : 'Withdrawn'}</span>
  return q.blocking ? <span class="waiting">Work blocked</span> : <span class="open-question">Open</span>
}

export function Questions() {
  const [split] = useState(() => matchMedia('(min-width: 850px)'))
  const [paneReady, setPaneReady] = useState(split.matches)
  // Mount the preview on demand, then keep any draft when the window narrows.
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
  const active = sorted.find((q) => q.key === key) ?? sorted[0]
  const dialog = sorted.find((q) => q.key === sheet)
  useEffect(() => {
    if (active && active.key !== key) setKey(active.key)
  }, [active?.key])
  return (
    <article class="page inbox question-list">
      <header>
        <h1>Questions</h1>
      </header>
      <div class="question-browser">
        <div class="question-rows">
          {sorted.map((q) => (
            <div
              class={'question-row ' + (q.blocking && q.status === 'open' ? 'urgent' : '')}
              key={q.key}
              data-active={active === q}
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
          <aside class="decision-pane">
            <Answer key={active.key} item={active} pane />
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

export function sendAnswer(key: string, body: AnswerBody) {
  return act(async () => {
    const result = await api.answer(key, body)
    if (questions.value) questions.value = questions.value.map((item) => (item.key === key ? result : item))
    if (question.value?.key === key && question.value.status === 'open') question.value = result
  })
}

export function choices(item: Question) {
  return item.options
    .map((text, index) => ({ text, index, recommended: item.recommended === index }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended))
}

export function AnswerSheet({ item, close }: { item: Question; close: () => void }) {
  return (
    <Sheet title={item.key} close={close}>
      <Answer key={item.key} item={item} close={close} />
    </Sheet>
  )
}

export function QuestionPage({ item: q }: { item: Question }) {
  return (
    <article class="page question-page">
      <PageHeader title={q.key} to="/q">
        <Thread url={q.thread.link} title={q.thread.title} />
        <button aria-label="Delete question" onClick={() => remove('questions', q.key)}>
          <Icon name="trash" />
        </button>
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

function Answer({ item: q, close, pane }: { item: Question; close?: () => void; pane?: boolean }) {
  const [selected, setSelected] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(false)
  const open = q.status === 'open'
  async function answer() {
    if (busy || (selected === null && !text.trim())) return
    setBusy(true)
    const sent = await sendAnswer(q.key, selected === null ? { text } : { option: selected })
    setBusy(false)
    setRetry(!sent)
    if (sent) close?.()
  }
  return (
    <div class="content answer-body">
      <div class="answer-scroll">
        <div class="prompt">
          <div class="line">
            <Project id={q.projectId} />
            {q.ticketKey && (
              <a class="action" href={'/t/' + q.ticketKey}>
                {q.ticketKey}
              </a>
            )}
            <span class="grow" />
            {pane ? <Thread url={q.thread.link} title={q.thread.title} /> : <Status item={q} />}
          </div>
          <h1>
            {pane ? (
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
          <div class="options">
            {choices(q).map(({ text: option, index: i }) => (
              <button
                class={option.length > 52 ? 'long' : ''}
                disabled={!open || busy}
                aria-pressed={(open ? selected : q.answer?.option) === i}
                onClick={() => {
                  setText('')
                  setSelected(i)
                }}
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
            <>
              <textarea
                aria-label="Your answer"
                placeholder="Your answer"
                rows={2}
                maxLength={LIMITS.answer}
                value={text}
                onInput={(e) => {
                  setSelected(null)
                  setText(e.currentTarget.value)
                }}
                disabled={busy}
              />
              {retry && close && (
                <div class="error" role="alert">
                  Answer could not be sent
                </div>
              )}
            </>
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
        <div class="answer-actions">
          <button
            class="primary confirm"
            disabled={busy || (selected === null && !text.trim())}
            onClick={() => void answer()}
          >
            {retry ? 'Retry' : 'Send answer'}
          </button>
        </div>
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
            <button
              role="switch"
              aria-label="Push"
              aria-checked={!!own}
              disabled={busy.value}
              onClick={() => void (own ? turnOff(own.endpointHash) : turnOn())}
            >
              <i class="switch" />
            </button>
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
                      href={n.questionKey ? '/q/' + n.questionKey : '/t/' + n.ticketKey}
                      onClick={() => {
                        if (!n.readAt) void act(() => api.read(n.id))
                      }}
                    >
                      <span class={'event ' + n.kind}>
                        <Icon name={n.kind === 'review' ? 'review' : n.kind === 'question' ? 'questions' : 'failed'} />
                      </span>
                      <div class="line">
                        <Project id={n.projectId} />
                        <span class="kind">{n.questionKey || n.ticketKey}</span>
                        <span class="grow" />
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

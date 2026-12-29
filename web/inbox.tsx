import { useEffect, useState } from 'preact/hooks'
import { LIMITS, type Question } from '../src/shared/types.ts'
import { act, notices, question, questions, remove } from './state.ts'
import { api } from './api.ts'
import { blocked, busy, canPush, loadPush, needsHomeScreen, ownHash, push, removeDevice, turnOff, turnOn } from './push.ts'
import { Icon } from './icons.tsx'
import { Gallery } from './media.tsx'
import { deliveryIssue } from './logic.ts'
import { markdown } from './markdown.ts'
import { Project, DeliveryState, Time, Thread, PageHeader } from './common.tsx'

function Status({ item: q }: { item: Question }) {
  if (deliveryIssue(q.delivery)) return <span class="failed">Delivery issue</span>
  if (q.status !== 'open') return <span>{q.status === 'answered' ? 'Answered' : 'Withdrawn'}</span>
  return q.blocking ? <span class="waiting">Work blocked</span> : <span class="open-question">Open</span>
}

export function Questions() {
  return (
    <article class="page inbox">
      <header>
        <h1>Questions</h1>
      </header>
      {questions.value?.map((q) => (
        <a class="question-row" href={'/q/' + q.key} key={q.key}>
          <div class="line">
            <Project id={q.projectId} />
            {q.key}
            <span class="grow" />
            <Status item={q} />
          </div>
          <h3>{q.question}</h3>
          {q.delivery?.error && <div class="error">{q.delivery.error}</div>}
        </a>
      ))}
      {questions.value?.length === 0 && (
        <div class="empty">
          <Icon name="questions" size={36} />
          No questions
        </div>
      )}
    </article>
  )
}

export function QuestionPage({ item: q }: { item: Question }) {
  const [selected, setSelected] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(false)
  const open = q.status === 'open'
  async function answer() {
    if (busy || (selected === null && !text.trim())) return
    setBusy(true)
    const sent = await act(async () => {
      const result = await api.answer(q.key, selected === null ? { text } : { option: selected })
      if (question.value?.key === q.key && question.value.status === 'open') question.value = result
    })
    setBusy(false)
    setRetry(!sent)
  }
  return (
    <article class="page">
      <PageHeader title={q.key} to="/q">
        <Thread url={q.thread.link} title={q.thread.title} />
        <button aria-label="Delete question" onClick={() => remove('questions', q.key)}>
          <Icon name="trash" />
        </button>
      </PageHeader>
      <div class="content">
        <div class="line">
          <Project id={q.projectId} />
          {q.ticketKey && (
            <a class="action" href={'/t/' + q.ticketKey}>
              {q.ticketKey}
            </a>
          )}
          <span class="grow" />
          <Status item={q} />
        </div>
        <h1>{q.question}</h1>
        <div class="markdown">{markdown(q.context)}</div>
        <Gallery files={q.media} />
        <div class="options">
          {q.options.map((option, i) => (
            <button
              disabled={!open || busy}
              aria-pressed={(open ? selected : q.answer?.option) === i}
              onClick={() => {
                setText('')
                setSelected(i)
              }}
            >
              <i />
              {option}
              {q.recommended === i && <span>Recommended</span>}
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
            <button
              class="primary confirm"
              disabled={busy || (selected === null && !text.trim())}
              onClick={() => void answer()}
            >
              {retry ? 'Retry' : 'Send answer'}
            </button>
          </>
        ) : (
          <>
            {q.answer && (
              <>
                <h2>Your answer</h2>
                <div class="markdown">{markdown(q.answer.text)}</div>
              </>
            )}
            {q.withdrawReason && <p>{q.withdrawReason}</p>}
            <DeliveryState item={q.delivery} />
          </>
        )}
      </div>
    </article>
  )
}

function Push() {
  const { available, subscriptions = [] } = push.value ?? {}
  const own = subscriptions.find((device) => device.endpointHash === ownHash.value)
  const others = subscriptions.filter((device) => device !== own)
  // Each change of a device also loads the notifications again.
  useEffect(() => void loadPush(), [notices.value])
  return (
    <div class="push">
      {needsHomeScreen && <p>Add to Home Screen to turn on push</p>}
      {available && canPush.value && (
        <div class="line">
          Push
          <span class="grow" />
          {own && (
            <button class="action" disabled={busy.value} onClick={() => void act(() => api.testPush(own.endpointHash))}>
              Send test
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
      {others.map((device) => (
        <div class="line device" key={device.endpointHash}>
          {device.label}
          {device.lastError && <span class="error">{device.lastError}</span>}
          <span class="grow" />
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
    </div>
  )
}

export function Notifications() {
  return (
    <article class="page inbox">
      <header>
        <h1>Notifications</h1>
        {!!notices.value?.length && (
          <div class="actions">
            <button onClick={() => void act(() => api.read())}>Mark all as read</button>
            <button
              onClick={() => {
                if (confirm('Clear all notifications?')) void act(() => api.clear())
              }}
            >
              Clear all
            </button>
          </div>
        )}
      </header>
      <Push />
      {notices.value?.map((n) => (
        <div class={'notice ' + (!n.readAt ? 'unread' : '')} key={n.id}>
          <a
            href={n.questionKey ? '/q/' + n.questionKey : '/t/' + n.ticketKey}
            onClick={() => {
              if (!n.readAt) void act(() => api.read(n.id))
            }}
          >
            <div class="line">
              <Project id={n.projectId} />
              <span class="grow" />
              <Time date={n.createdAt} />
            </div>
            <h3>{n.title}</h3>
            {n.kind !== 'question' && <div class={n.kind === 'review' ? '' : 'failed'}>{n.body}</div>}
          </a>
          <button aria-label="Delete notification" onClick={() => void act(() => api.clear(n.id))}>
            <Icon name="close" size={17} />
          </button>
        </div>
      ))}
      {notices.value?.length === 0 && (
        <div class="empty">
          <Icon name="bell" size={36} />
          No notifications
        </div>
      )}
    </article>
  )
}

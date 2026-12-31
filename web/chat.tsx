import { useState, useEffect } from 'preact/hooks'
import type { Project, ProjectThread } from '../src/shared/types.ts'
import { api } from './api.ts'
import { board, chatProject, projects, refresh } from './state.ts'
import { Sheet, Thread, Time } from './common.tsx'
import { Icon } from './icons.tsx'

export function ChatRow({ item, close }: { item: Project; close: () => void }) {
  const chat = item.orchestrator
  const waiting = board.value!.tickets.filter(
    (t) => t.projectId === item.id && t.delivery?.reason === 'no_orchestrator',
  ).length
  return (
    <div class="chat-row">
      {chat?.link ? (
        <Thread url={chat.link} title={chat.title} />
      ) : (
        <span class={waiting ? 'blocked' : ''}>
          {chat?.title || (waiting ? waiting + ' waiting' : 'No orchestrator')}
        </span>
      )}
      {item.dispatcher?.lost && <span class="blocked lost">Dispatcher lost</span>}
      <button
        aria-label={'Choose orchestrator for ' + item.label}
        onClick={() => {
          close()
          chatProject.value = item.id
        }}
      >
        {chat ? 'Change' : 'Choose chat'}
      </button>
    </div>
  )
}

export function ChatPicker() {
  const item = projects.value.find((p) => p.id === chatProject.value)
  return item ? <Chooser key={item.id} item={item} /> : null
}

function Chooser({ item }: { item: Project }) {
  const chat = item.orchestrator
  const [threads, setThreads] = useState<ProjectThread[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const close = () => (chatProject.value = null)
  useEffect(() => {
    let active = true
    api
      .threads(item.id)
      .then((result) => {
        if (active) setThreads(result)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [attempt])
  async function save(next: ProjectThread | null) {
    if (busy) return
    if (
      !confirm(
        next
          ? 'Send Todo tickets and comments for ' + item.label + ' to “' + (next.title || 'Untitled chat') + '”?'
          : 'Clear the orchestrator chat for ' + item.label + '?',
      )
    )
      return
    setBusy(true)
    setError('')
    try {
      await api.orchestrator(item.id, next?.id ?? null)
      await refresh()
      if (chatProject.value === item.id) close()
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet title={item.label + ' orchestrator'} close={close}>
      {error && (
        <div class="error" role="alert">
          {error}
          {!threads && (
            <button
              onClick={() => {
                setError('')
                setAttempt(attempt + 1)
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
      {chat && (
        <button class="row failed" disabled={busy} onClick={() => void save(null)}>
          Clear chat
        </button>
      )}
      {!threads && !error && <p>Loading chats…</p>}
      {threads?.length === 0 && <p>No chats</p>}
      {threads?.map((t) => (
        <button
          key={t.id}
          class="row thread-choice"
          disabled={busy}
          aria-pressed={t.id === chat?.id}
          onClick={() => (t.id === chat?.id ? close() : void save(t))}
        >
          <span>{t.title || 'Untitled chat'}</span>
          <Time date={t.updatedAt} />
          {t.id === chat?.id && <Icon name="check" />}
        </button>
      ))}
    </Sheet>
  )
}

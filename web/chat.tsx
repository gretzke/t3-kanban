import { useCallback, useRef, useState } from 'preact/hooks'
import type { Project, ProjectThread, OrchestratorState, SubProject, ThreadRef } from '../src/shared/types.ts'
import { api } from './api.ts'
import { board, projectSheet, projects, refresh } from './state.ts'
import { Sheet, Time } from './common.tsx'
import { areaName, canAddPart, chatStatus, partOf, projectChat, waitingForChat } from './logic.ts'
import { isWebLink, outsideLink } from './links.ts'
import { Icon } from './icons.tsx'
import { PartForm, useThreads } from './sub-project.tsx'

export function ChatStatus({ area }: { area: OrchestratorState }) {
  const status = chatStatus(area)
  return (
    <>
      {status && <span class={'chat-status' + (area.chatStart === 'failed' ? ' failed' : '')}>{status}</span>}
      {area.dispatcher?.lost && <span class="chat-status failed">Dispatcher lost</span>}
    </>
  )
}

interface Props {
  item: Project
  part?: SubProject
}

export function BoardChat({ id }: { id: string }) {
  const item = projects.value.find((p) => p.id === id)
  return item ? <ChatControls item={item} {...projectChat(item)} /> : null
}

interface ControlProps extends Props {
  chat?: ThreadRef | null
  /** In the menu the chooser stays next to the link and closes the menu. */
  close?: () => void
}

export function ChatControls({ item, part, chat = (part ?? item).orchestrator, close }: ControlProps) {
  const area = part ?? item
  const name = areaName(item, part)
  const waiting = close ? waitingForChat(board.value!.tickets, item.id, part) : 0
  const action = (chat ? 'Change' : 'Choose') + ' orchestrator for ' + name
  const link = 'Open chat for ' + name
  const href = chat?.link
  const canOpen = isWebLink(href)
  // Live registration swaps a focused button for a link, or the reverse.
  const focused = useRef(false)
  const keepFocus = useCallback((node: HTMLElement | null) => {
    if (!node) return
    if (focused.current) node.focus({ preventScroll: true })
    return () => {
      focused.current = document.activeElement === node
    }
  }, [])
  const ref = close ? undefined : keepFocus
  return (
    <>
      {canOpen && (
        <a ref={ref} class="chat-control" aria-label={link} title={(close && chat?.title) || link} {...outsideLink(href)}>
          <Icon name="comment" size={17} />
        </a>
      )}
      {(close || !canOpen) && (
        <button
          ref={ref}
          class="chat-control"
          aria-label={action + (waiting ? ', ' + waiting + ' waiting' : '')}
          title={action}
          onClick={() => {
            close?.()
            projectSheet.value = { projectId: item.id, subProjectId: part?.id }
          }}
        >
          {chat ? (
            <Icon name="edit" size={16} />
          ) : (
            <>
              {!!waiting && <span>{waiting} waiting</span>}
              <Icon name={area.chatStart === 'starting' ? 'clock' : 'add-chat'} size={18} />
            </>
          )}
        </button>
      )}
    </>
  )
}

export function ChatPicker() {
  const target = projectSheet.value
  const item = projects.value.find((p) => p.id === target?.projectId)
  if (!target || !item) return null
  const part = partOf(item, target.subProjectId)
  if (target.subProjectId && !part) return null
  const key = JSON.stringify(target)
  return target.form ? <PartForm key={key} item={item} part={part} /> : <Chooser key={key} item={item} part={part} />
}

function Chooser({ item, part }: Props) {
  const area = part ?? item
  const chat = area.orchestrator
  const name = areaName(item, part)
  const { threads, loadingError, retry } = useThreads(item, part)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const starting = area.chatStart === 'starting'
  const lost = area.dispatcher?.lost
  const close = () => (projectSheet.value = null)
  async function save(next: ProjectThread | 'new' | null) {
    if (busy || starting) return
    const question =
      next === 'new'
        ? 'Start a new orchestrator chat with full access for ' + name + '?'
        : next
          ? 'Send Todo tickets and comments for ' + name + ' to “' + (next.title || 'Untitled chat') + '”?'
          : 'Clear the orchestrator chat for ' + name + '?'
    if (!confirm(question)) return
    const target = projectSheet.value
    await change(async () => {
      if (next === 'new') await api.startChat(item.id, part?.id)
      else await api.orchestrator(item.id, next?.id ?? null, part?.id)
      await refresh()
      if (projectSheet.value === target) close()
    })
  }
  function repair() {
    return change(async () => {
      await api.repairDispatcher(item.id, part?.id)
      await refresh()
    })
  }
  async function change(run: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await run()
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet title={name + ' orchestrator'} close={busy ? undefined : close}>
      <div class="chat-actions">
        {part ? (
          <button
            class="row"
            disabled={busy}
            onClick={() => (projectSheet.value = { projectId: item.id, subProjectId: part.id, form: 'edit' })}
          >
            <Icon name="edit" size={17} /> Edit sub-project
          </button>
        ) : (
          canAddPart(item) && (
            <button
              class="row"
              disabled={busy}
              onClick={() => (projectSheet.value = { projectId: item.id, form: 'new' })}
            >
              <Icon name="plus" size={17} /> New sub-project
            </button>
          )
        )}
        <ChatStatus area={area} />
        {lost && (
          <button class="row" disabled={busy || lost.isRepairing} onClick={() => void repair()}>
            <Icon name="play" size={17} /> {lost.isRepairing ? 'Starting…' : 'Start again'}
          </button>
        )}
        {!item.hidden && !chat && !starting && (
          <button class="row" disabled={busy} onClick={() => void save('new')}>
            <Icon name="add-chat" size={17} /> New chat
          </button>
        )}
      </div>
      {error && (
        <div class="error" role="alert">
          {error}
        </div>
      )}
      {!starting && (
        <>
          {loadingError && (
            <div class="error" role="alert">
              {loadingError}
              <button onClick={retry}>Retry</button>
            </div>
          )}
          {!threads && !loadingError && <p>Loading chats…</p>}
          {threads?.length === 0 && !loadingError && <p>No existing chats</p>}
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
          {(chat || area.inactiveOrchestrator) && (
            <button class="row failed" disabled={busy} onClick={() => void save(null)}>
              Clear chat
            </button>
          )}
        </>
      )}
    </Sheet>
  )
}

import type { App } from './app.ts'
import type { AreaId } from './areas.ts'
import { now } from './db.ts'
import type { ChatState } from './t3-db.ts'

/*
 * The saved states of the orchestrator chats. The board keeps the last state that it read, so that a T3 Code database
 * that cannot be read never takes the work away from a chat.
 */

/**
 * SQL for the saved state of the chat in this column, null without a chat. A chat of which nothing was read yet counts
 * as live.
 */
export function stateOfChat(column: string): string {
  return `CASE WHEN ${column} IS NOT NULL
    THEN COALESCE((SELECT chat_state FROM threads WHERE thread_id = ${column}), 'live') END`
}

/** Reads the state of these threads in T3 Code and saves what changed. Returns the threads that changed. */
export function saveChatStates(app: App, threadIds: string[]): string[] {
  const states = app.t3db.chatStates(threadIds)
  // Without a state the saved one stays.
  const changed = [...(states ?? [])].filter(([threadId, state]) => state !== savedState(app, threadId))
  for (const [threadId, state] of changed) saveChat(app, threadId, state, null)
  return changed.map(([threadId]) => threadId)
}

/**
 * At a registration. Without a readable state the chat counts as live, because an old saved state says nothing about
 * the new registration.
 */
export function insertChat(app: App, area: AreaId, threadId: string): void {
  saveChat(app, threadId, app.t3db.chatState(threadId) ?? 'live', area)
}

export function savedState(app: App, threadId: string): ChatState {
  return app.db.get<{ state: ChatState }>('SELECT chat_state AS state FROM threads WHERE thread_id = ?', threadId)?.state ?? 'live'
}

/** The thread is or was the orchestrator chat of a project, and it is settled, archived or deleted now. */
export function isInactiveChat(app: App, threadId: string): boolean {
  const wasChat = app.db.get('SELECT 1 FROM threads WHERE thread_id = ? AND chat_of IS NOT NULL', threadId)
  return wasChat !== undefined && (app.t3db.chatState(threadId) ?? savedState(app, threadId)) !== 'live'
}

/** A thread can register before the board read its link and title, so it can have no row yet. */
function saveChat(app: App, threadId: string, state: ChatState, area: AreaId | null): void {
  const before = savedState(app, threadId)
  app.db.run(
    `INSERT INTO threads (thread_id, seen_at, chat_state, chat_of, chat_sub_project_id) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET chat_state = excluded.chat_state,
       chat_of = COALESCE(excluded.chat_of, chat_of),
       chat_sub_project_id = CASE WHEN excluded.chat_of IS NULL THEN chat_sub_project_id
         ELSE excluded.chat_sub_project_id END`,
    threadId,
    now(),
    state,
    area?.projectId ?? null,
    area?.subProjectId ?? null,
  )
  if (state !== before) app.log('info', 'orchestrator.state', { thread: threadId, state })
}

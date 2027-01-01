import type { App } from './app.ts'
import { areaOfOrchestrator } from './areas.ts'
import { now } from './db.ts'
import { workingChat } from './receivers.ts'

export interface SignInRow {
  name: string
  project_id: string
  reporter_id: string
  note: string
  dialog_thread_id: string
  is_chat: number
  message_id: number | null
  asked_at: string
  is_open: number
}

export function signInByName(app: App, name: string): SignInRow | undefined {
  return app.db.get('SELECT * FROM sign_ins WHERE name = ?', name)
}

export function signInOfMessage(app: App, messageId: number): SignInRow | undefined {
  return app.db.get('SELECT * FROM sign_ins WHERE message_id = ?', messageId)
}

export function openSignIns(app: App): SignInRow[] {
  return app.db.all('SELECT * FROM sign_ins WHERE is_open = 1 ORDER BY asked_at, rowid')
}

/** Without a state from T3 Code, a thread keeps its dialog. For a chat the last saved state counts. */
export function canAsk(app: App, row: SignInRow): boolean {
  const thread = row.dialog_thread_id
  if (!row.is_chat) return app.t3db.chatState(thread) !== 'gone'
  const area = areaOfOrchestrator(app, thread)
  return area?.chat === thread && workingChat(app, area)?.chat === thread
}

export function lostSignIns(app: App, time: number): SignInRow[] {
  return openSignIns(app).filter((row) => time - Date.parse(row.asked_at) >= app.config.timing.signInMs || !canAsk(app, row))
}

/** Update in place so the waiters stay with the name. */
export function saveSignIn(app: App, row: SignInRow): void {
  app.db.run(
    `INSERT INTO sign_ins (name, project_id, reporter_id, note, dialog_thread_id, is_chat, message_id, asked_at, is_open)
     VALUES (:name, :project_id, :reporter_id, :note, :dialog_thread_id, :is_chat, :message_id, :asked_at, :is_open)
     ON CONFLICT(name) DO UPDATE SET project_id = excluded.project_id, reporter_id = excluded.reporter_id,
       note = excluded.note, dialog_thread_id = excluded.dialog_thread_id, is_chat = excluded.is_chat,
       message_id = excluded.message_id, asked_at = excluded.asked_at, is_open = excluded.is_open`,
    { ...row },
  )
}

export function addWaiter(app: App, name: string, threadId: string, projectId: string, joinedAt = now()): void {
  app.db.run(
    `INSERT INTO sign_in_waiters (name, thread_id, project_id, joined_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name, thread_id) DO UPDATE SET joined_at = MAX(joined_at, excluded.joined_at)`,
    name,
    threadId,
    projectId,
    joinedAt,
  )
}

/** A late report must not wake agents that stopped weeks ago. */
export const KEPT_WAIT_MS = 7 * 24 * 60 * 60 * 1000

export interface Waiter {
  thread_id: string
  project_id: string
}

export function waitersOf(app: App, name: string): Waiter[] {
  return app.db.all(
    'SELECT thread_id, project_id FROM sign_in_waiters WHERE name = ? AND joined_at >= ? ORDER BY joined_at, rowid',
    name,
    new Date(Date.now() - KEPT_WAIT_MS).toISOString(),
  )
}

export function removeWaiter(app: App, name: string, threadId: string): void {
  app.db.run('DELETE FROM sign_in_waiters WHERE name = ? AND thread_id = ?', name, threadId)
}

export function deleteSignIn(app: App, name: string): void {
  app.db.run('DELETE FROM sign_ins WHERE name = ?', name)
}

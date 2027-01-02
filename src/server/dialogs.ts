import type { App } from './app.ts'
import { areaOfOrchestrator } from './areas.ts'
import { workingChat } from './receivers.ts'

/** Without a state from T3 Code, the last saved state counts. */
export function isWorkingChat(app: App, thread: string): boolean {
  const area = areaOfOrchestrator(app, thread)
  return area?.chat === thread && workingChat(app, area)?.chat === thread
}

/** A working chat gets time to open a dialog and to act on the answer. */
export function needsUser(
  app: App,
  { chat, subject, messageId, askedAt }: { chat: string; subject: string; messageId: number | null; askedAt: string },
  time: number,
): boolean {
  const dialogs = app.t3db.dialogsAbout(chat, subject, askedAt)
  if (dialogs?.some((dialog) => dialog.isOpen)) return false
  if (messageId === null || !app.db.get("SELECT 1 FROM messages WHERE id = ? AND state IN ('pending', 'sending')", messageId)) {
    const run = app.t3db.lastTurn(chat)?.run
    if (run?.status === 'failed' && run.endedAt && run.endedAt >= askedAt) return true
  }
  const endedAt = dialogs?.at(-1)?.endedAt
  const since = Math.max(Date.parse(askedAt), endedAt ? Date.parse(endedAt) || 0 : 0)
  return time - since >= app.config.timing.dialogMs
}

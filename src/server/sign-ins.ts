import { LIMITS, type SignIn, type SignInDone, type SignInReport } from '../shared/types.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { areaOfDispatcher, areaOfOrchestrator, chatsAbove, isDeleted, mainPart, type AreaId } from './areas.ts'
import { now } from './db.ts'
import { conflict } from './errors.ts'
import { signInReportText } from './messages.ts'
import { addSignInDone, addSignInRequest, cancelSignInRequest, refreshChats } from './outbox.ts'
import { projectLabel, threadRef, type ProjectRow } from './projects.ts'
import { workingChat } from './receivers.ts'
import {
  addWaiter,
  canAsk,
  deleteSignIn,
  openSignIns,
  removeWaiter,
  saveSignIn,
  signInByName,
  waitersOf,
  type SignInRow,
} from './sign-in-entries.ts'

function callerArea(app: App, projectId: string, thread: string): AreaId {
  const own = areaOfOrchestrator(app, thread) ?? areaOfDispatcher(app, thread)
  if (own) return isDeleted(app, own) ? mainPart(own.projectId) : own
  return chatsAbove(app, projectId, thread)?.[0]?.area ?? mainPart(projectId)
}

export function reportEnded(app: App, actor: Actor, project: ProjectRow, name: string, note: string): SignInReport {
  const thread = requireThread(actor)
  refreshChats(app)
  return app.db.tx(() => {
    const area = callerArea(app, project.id, thread)
    const chat = workingChat(app, area)
    const old = signInByName(app, name)
    const report = (row: SignInRow, isNew: boolean): SignInReport => {
      const role = row.dialog_thread_id === thread ? 'ask' : 'wait'
      const asker = threadRef(app, row.dialog_thread_id)
      const askedAt = row.asked_at
      app.log('info', 'sign-in.ended', { name, project: area.projectId, isNew })
      return { name, role, isNew, askedAt, asker, instructions: signInReportText(app.command, name, { role, isNew, askedAt }) }
    }
    if (old?.is_open && (old.is_chat || old.dialog_thread_id === thread || !chat)) {
      if (old.dialog_thread_id === thread) cancelSignInRequest(app, old.message_id)
      else addWaiter(app, name, thread, area.projectId)
      return report(old, false)
    }

    // A renewal of a closed entry also takes one place.
    if (!old?.is_open && openSignIns(app).length >= LIMITS.signIns) {
      throw conflict(`Already ${LIMITS.signIns} sign-ins wait for the user.`)
    }
    // A late answer in the old chat can still end the request that waits behind it.
    const keep = old?.is_chat && canAsk(app, old)
    const asker = keep ? old.dialog_thread_id : chat?.chat ?? thread
    if (old) {
      if (!old.is_chat) addWaiter(app, name, old.dialog_thread_id, old.project_id, old.asked_at)
      cancelSignInRequest(app, old.message_id)
    }
    const row: SignInRow = {
      name,
      project_id: area.projectId,
      reporter_id: thread,
      note,
      dialog_thread_id: asker,
      is_chat: keep || chat ? 1 : 0,
      message_id: null,
      asked_at: now(),
      is_open: 1,
    }
    saveSignIn(app, row)
    removeWaiter(app, name, asker)
    if (thread !== asker) {
      addWaiter(app, name, thread, area.projectId)
      const receiver = keep ? areaOfOrchestrator(app, asker)! : chat!.area
      row.message_id = addSignInRequest(app, receiver)
      app.db.run('UPDATE sign_ins SET message_id = ? WHERE name = ?', row.message_id, name)
    }
    return report(row, true)
  })
}

export function reportDone(app: App, actor: Actor, name: string): SignInDone {
  const caller = actor.type === 'agent' ? actor.threadId : null
  refreshChats(app)
  return app.db.tx(() => {
    const row = signInByName(app, name)
    let told = 0
    if (row) {
      cancelSignInRequest(app, row.message_id)
      const waiters = waitersOf(app, name).filter((waiter) => waiter.thread_id !== caller)
      deleteSignIn(app, name)
      told = addSignInDone(app, name, waiters, caller)
    }
    app.log('info', 'sign-in.done', { name, told })
    return { name, told }
  })
}

export function listSignIns(app: App, threadId: string | null): SignIn[] {
  refreshChats(app)
  return openSignIns(app).map((row) => ({
    name: row.name,
    askedAt: row.asked_at,
    asker: threadRef(app, row.dialog_thread_id),
    isThisThread: row.dialog_thread_id === threadId,
    project: projectLabel(app, row.project_id),
    note: row.note,
    waiting: waitersOf(app, row.name).length,
  }))
}

import { LIMITS, type SignIn, type SignInDone, type SignInReport } from '../shared/types.ts'
import { requireThread, type Actor, type App } from './app.ts'
import { areaOfOrchestrator, callerArea, mainPart } from './areas.ts'
import { now } from './db.ts'
import { conflict } from './errors.ts'
import { signInReportText } from './messages.ts'
import { addSignInDone, addSignInRequest, cancelSignInRequest, refreshChats } from './outbox.ts'
import { projectLabel, threadRef, type ProjectRow } from './projects.ts'
import { askForSignIn, withdrawSignInQuestion } from './questions.ts'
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

export function reportEnded(app: App, actor: Actor, project: ProjectRow, name: string, note: string): SignInReport {
  const thread = requireThread(actor)
  refreshChats(app)
  return app.db.tx(() => {
    const area = callerArea(app, project.id, thread) ?? mainPart(project.id)
    const chat = workingChat(app, area)
    const old = signInByName(app, name)
    const report = (row: SignInRow, isNew: boolean): SignInReport => {
      const role = row.dialog_thread_id === thread ? 'ask' : 'wait'
      const asker = row.is_chat ? threadRef(app, row.dialog_thread_id) : null
      const askedAt = row.asked_at
      app.log('info', 'sign-in.ended', { name, project: area.projectId, isNew })
      return { name, role, isNew, askedAt, asker, instructions: signInReportText(app.command, name, { role, isNew, askedAt, asker }) }
    }
    if (old?.is_open) {
      if (old.dialog_thread_id === thread) cancelSignInRequest(app, old.message_id)
      else addWaiter(app, name, thread, area.projectId)
      return report(old, false)
    }

    // A renewal of a closed entry also takes one place.
    if (openSignIns(app).length >= LIMITS.signIns) {
      throw conflict(`Already ${LIMITS.signIns} sign-ins wait for the user.`)
    }
    // A late answer in the old chat can still end the request that waits behind it.
    const keep = old?.is_chat && canAsk(app, old)
    const asker = keep ? old.dialog_thread_id : chat?.chat ?? ''
    if (old) {
      withdrawSignInQuestion(app, old.question_number, 'The board asks again.')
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
      is_told: 0,
      question_number: null,
    }
    saveSignIn(app, row)
    if (asker) removeWaiter(app, name, asker)
    if (thread !== asker) addWaiter(app, name, thread, area.projectId)
    if (!asker) askForSignIn(app, row)
    else if (thread !== asker) {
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
  return app.db.tx(() => ({ name, told: closeSignIn(app, name, caller) }))
}

/** A done report or the first option of the board question. In the transaction of the caller. */
export function closeSignIn(app: App, name: string, caller: string | null): number {
  const row = signInByName(app, name)
  let told = 0
  if (row) {
    cancelSignInRequest(app, row.message_id)
    withdrawSignInQuestion(app, row.question_number, 'The sign-in is done.')
    const waiters = waitersOf(app, name).filter((waiter) => waiter.thread_id !== caller)
    deleteSignIn(app, name)
    told = addSignInDone(app, name, waiters, caller)
  }
  app.log('info', 'sign-in.done', { name, told })
  return told
}

export function listSignIns(app: App, threadId: string | null): SignIn[] {
  refreshChats(app)
  return openSignIns(app).map((row) => ({
    name: row.name,
    askedAt: row.asked_at,
    asker: row.is_chat ? threadRef(app, row.dialog_thread_id) : null,
    isThisThread: row.dialog_thread_id === threadId,
    project: projectLabel(app, row.project_id),
    note: row.note,
    waiting: waitersOf(app, row.name).length,
  }))
}

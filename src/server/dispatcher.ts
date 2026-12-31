import type { Delivery, DispatcherInfo, HandOverInfo, Project } from '../shared/types.ts'
import { busyAgentsBelow } from './agents.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import {
  areaOf,
  areaOfCaller,
  areaOfDispatcher,
  areaOfOrchestrator,
  areasOfProject,
  isDeleted,
  isSameArea,
  logFieldsOf,
  mainPart,
  saveAreaThreads,
  type Area,
  type AreaId,
} from './areas.ts'
import { now } from './db.ts'
import { AppError, conflict, UNREADABLE_THREADS } from './errors.ts'
import {
  cancelFailedWake,
  cancelWakes,
  currentDispatcher,
  hasHandedOver,
  insertDispatcher,
  isRepairing,
  isShown,
  MAX_WAKES,
  reportReceivers,
  saveLoss,
} from './losses.ts'
import { handOverText, renewText } from './messages.ts'
import {
  addLoss,
  addNote,
  addWake,
  deliveryOf,
  hasOpenRenewal,
  isSendingTo,
  lastNotes,
  makeBoardMessagesDue,
  orderedText,
  pauseOf,
  refreshChats,
  refreshDispatcher,
  settledText,
  targetOfDelivery,
} from './outbox.ts'
import { areaLabel, projectLabel, projectView, subProjectIn, threadRef, type ProjectRow } from './projects.ts'
import { ownChatOf } from './receivers.ts'
import { renewalCommand } from './t3-db.ts'

/**
 * The background agent below the orchestrator chat that gets the messages of the board in its place, so that only the
 * user starts a turn of the chat.
 */

const MAX_NOTES = 10
const MAX_AGENTS = 5

/** Without an area the one of the thread. */
export function dispatcherInfo(app: App, project: ProjectRow, threadId: string | null, named?: AreaId): DispatcherInfo {
  // The user can have reopened or settled the chat a moment ago.
  refreshChats(app)
  const view = projectView(app, project.id)
  const area = named ?? currentArea(app, project.id, threadId)
  const subProject = subProjectIn(view, area.subProjectId)
  const { dispatcher: ref } = subProject ?? view
  const dispatcher = ref && currentDispatcher(app, ref.id)
  return {
    project: view,
    subProject,
    isThisThread: ref !== null && ref.id === threadId,
    handedOverAt: dispatcher?.lost_reason === 'handed_over' ? dispatcher.lost_since : null,
    messages: lastNotes(app, area, MAX_NOTES),
  }
}

/** The area of the caller. The main part in place of a deleted sub-project. */
export function currentArea(app: App, projectId: string, threadId: string | null): AreaId {
  const area = areaOfCaller(app, projectId, threadId)
  return isDeleted(app, area) ? mainPart(projectId) : area
}

/** The area of the chat, of the dispatcher or of one that handed over, in the transaction of the caller. */
function ownArea(app: App, project: ProjectRow, threadId: string): Area {
  const area = areaOfCaller(app, project.id, threadId)
  if (isDeleted(app, area)) throw conflict(`The sub-project ${area.name} was deleted.`)
  return area
}

export function registerDispatcher(app: App, actor: Actor, project: ProjectRow, replace: boolean): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const { area, buffers } = areaAbove(app, project, threadId)
    const { dispatcher: registered } = area
    // The setup of a dispatcher does not use --replace, so two that start at the same time do not take turns.
    const isNeeded = registered !== null && currentDispatcher(app, registered)!.lost_reason === null
    if (isNeeded && registered !== threadId && !replace) {
      throw conflict(
        `${areaLabel(app, area)} already has a dispatcher: ${threadRef(app, registered).link ?? registered}. ` +
          'Use --replace only if this agent takes over.',
      )
    }
    const before = areaOfOrchestrator(app, threadId)
    if (before?.dispatcher === threadId && !isSameArea(before, area)) saveDispatcher(app, before, null)
    insertDispatcher(app, area, threadId, buffers)
    saveDispatcher(app, area, threadId)
  })
  return dispatcherInfo(app, project, threadId)
}

/** The area of the nearest registered chat above the thread, and the agents between them. */
function areaAbove(app: App, project: ProjectRow, threadId: string): { area: Area; buffers: string[] } {
  const areas = areasOfProject(app, project.id).filter(({ chat }) => chat !== null)
  const label = projectLabel(app, project.id)
  if (areas.length === 0) throw conflict(`${label} has no orchestrator chat. Only the user makes a chat the orchestrator.`)
  const found = areas.flatMap((area) => {
    const buffers = app.t3db.threadsAbove(threadId, area.chat!)
    if (buffers === null) throw new AppError('unavailable', UNREADABLE_THREADS)
    return buffers === 'outside' ? [] : [{ area, buffers }]
  })
  const nearest = found.sort((a, b) => a.buffers.length - b.buffers.length)[0]
  if (!nearest) {
    throw forbidden(
      areas.length === 1
        ? `Only an agent below the orchestrator chat of ${areaLabel(app, areas[0]!)} can be its dispatcher.`
        : `Only an agent below an orchestrator chat of ${label} can be a dispatcher.`,
    )
  }
  if (nearest.buffers.length === 0) {
    throw forbidden(
      'This agent is directly below the orchestrator chat, so each of its turns would wake that chat. ' +
        'Start the dispatcher through a buffer agent.',
    )
  }
  return nearest
}

/** The orchestrator chat gets the messages again. */
export function removeDispatcher(app: App, actor: Actor, project: ProjectRow): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const area = ownArea(app, project, threadId)
    const label = areaLabel(app, area)
    if (threadId !== area.chat && threadId !== area.dispatcher) {
      throw forbidden(`Only the orchestrator chat or the dispatcher of ${label} can remove the dispatcher.`)
    }
    if (area.dispatcher === null) throw conflict(`${label} has no dispatcher.`)
    saveDispatcher(app, area, null)
  })
  return dispatcherInfo(app, project, threadId)
}

/** In the transaction of the caller. */
function saveDispatcher(app: App, area: Area, threadId: string | null): void {
  saveAreaThreads(app, area, area.chat, threadId)
  if (area.dispatcher !== threadId) cancelWakes(app, area)
  makeBoardMessagesDue(app, area.projectId)
  reportReceivers(app)
  app.log('info', 'dispatcher.changed', { ...logFieldsOf(area), thread: threadId })
}

/**
 * The dispatcher wrote its open work into the tickets, so its context can go. Where the board knows a command for that,
 * it empties the context in the same thread. Else the dispatcher hands over to a fresh one.
 */
export function renewOrHandOver(app: App, actor: Actor, project: ProjectRow): HandOverInfo {
  const threadId = requireThread(actor)
  const instructions = app.db.tx(() => {
    const area = ownArea(app, project, threadId)
    if (area.dispatcher !== threadId) throw forbidden(`Only the dispatcher of ${areaLabel(app, area)} can hand over.`)
    if (hasHandedOver(app, area, threadId)) return handOverText(app.command)
    if (hasOpenRenewal(app, area, threadId)) return renewText()
    const driver = app.t3db.driverOf(threadId)
    if (driver === undefined) throw new AppError('unavailable', UNREADABLE_THREADS)
    // The dispatcher works again.
    cancelFailedWake(app, area)
    const command = renewalCommand(driver)
    if (command === null) {
      handOver(app, threadId)
      return handOverText(app.command)
    }
    checkPause(app, threadId)
    checkOwnWork(app, threadId)
    addWake(app, area, threadId, 'renewed', command)
    app.log('info', 'dispatcher.renews', { ...logFieldsOf(area), thread: threadId })
    return renewText()
  })
  return { ...dispatcherInfo(app, project, threadId), instructions }
}

function checkPause(app: App, threadId: string): void {
  const pause = pauseOf(app, threadId)
  if (pause === null) return
  throw conflict(
    `The board emptied your context ${minutes(Math.floor(pause.sinceMs / 60_000))} ago. Continue your work. ` +
      `You can run this command again in ${minutes(Math.ceil(pause.leftMs / 60_000))}.`,
  )
}

const minutes = (count: number) => `${count} ${count === 1 ? 'minute' : 'minutes'}`

/**
 * Until the next dispatcher registers, the board keeps all messages. While an agent of this one works, T3 Code does not
 * wake the buffer, so nothing would start the next one.
 */
function handOver(app: App, threadId: string): void {
  const busy = busyAgentsBelow(app, threadId, new Date())
  if (!busy) throw new AppError('unavailable', UNREADABLE_THREADS)
  if (busy.length > 0) {
    const titles = busy.slice(0, MAX_AGENTS).map((title) => `"${title}"`).join(', ')
    const more = busy.length > MAX_AGENTS ? ` and ${busy.length - MAX_AGENTS} more` : ''
    throw conflict(
      `These agents still work or wait: ${titles}${more}. End your turn with one short sentence. ` +
        'When the end of the last one wakes you, run this command again.',
    )
  }
  checkOwnWork(app, threadId)
  saveLoss(app, threadId, { reason: 'handed_over', since: now(), runId: null })
}

function checkOwnWork(app: App, threadId: string): void {
  const own = app.t3db.openWorkOf(threadId)
  if (!own) throw new AppError('unavailable', UNREADABLE_THREADS)
  if (own.hasBackgroundTask) {
    throw conflict('You still have a background task. Stop it, or wait for it. Then run this command again.')
  }
  if (own.hasQueuedRun || isSendingTo(app, threadId)) {
    throw conflict(
      'One more message is on its way to you. End your turn with one short sentence. ' +
        'The message wakes you, then run this command again.',
    )
  }
}

/**
 * The user presses "Start again". The board wakes a dispatcher that failed once more. If that did not help, or if no wake
 * can, it asks the chat for a new one.
 */
export function repairDispatcher(app: App, actor: Actor, { projectId, subProjectId }: AreaId): Project {
  requireHuman(actor)
  repairArea(app, () => areaOf(app, projectId, subProjectId))
  return projectView(app, projectId)
}

/**
 * For the dispatcher that this message waits for now. It can be the one of another part of the project than the ticket
 * or the question.
 */
export function repairOfDelivery(app: App, actor: Actor, messageId: number): Delivery {
  requireHuman(actor)
  repairArea(app, () => {
    const target = targetOfDelivery(app, messageId)
    const area = target === null ? undefined : areaOfDispatcher(app, target)
    if (!area || area.dispatcher !== target) throw conflict('This message does not wait for a dispatcher.')
    return area
  })
  return deliveryOf(app, messageId)
}

/**
 * The user can have reopened or settled the chat a moment ago, and the dispatcher can work again since the last check.
 * Not in the transaction of the repair, because a conflict undoes that.
 */
function repairArea(app: App, find: () => Area): void {
  refreshChats(app)
  app.db.tx(() => refreshShownLoss(app, find()))
  app.db.tx(() => repair(app, find()))
}

function refreshShownLoss(app: App, area: Area): void {
  const dispatcher = area.dispatcher === null ? undefined : currentDispatcher(app, area.dispatcher)
  const time = Date.now()
  if (!dispatcher || !isShown(app, dispatcher, time)) return
  // One that is still gone has no turn that matters.
  if (dispatcher.lost_reason === 'gone' && app.t3db.chatState(dispatcher.thread_id) === 'gone') return
  if (refreshDispatcher(app, dispatcher, time) === 'unreadable') throw new AppError('unavailable', UNREADABLE_THREADS)
}

function repair(app: App, area: Area): void {
  if (area.dispatcher === null) throw conflict(`${areaLabel(app, area)} has no dispatcher.`)
  const dispatcher = currentDispatcher(app, area.dispatcher)!
  const chat = ownChatOf(app, area)
  if (dispatcher.lost_reason !== null) checkChatOf(app, area, chat)
  const time = Date.now()
  if (!isShown(app, dispatcher, time)) throw conflict('The dispatcher works.')
  if (isRepairing(app, dispatcher, time)) throw conflict('The board already starts the dispatcher.')
  if (dispatcher.lost_reason === 'failed' && dispatcher.wakes === MAX_WAKES) {
    addWake(app, area, area.dispatcher, 'failed', null)
  } else {
    if (chat.state !== 'live') throw conflict('Choose an orchestrator chat first.')
    addLoss(app, area, area.dispatcher)
  }
  reportReceivers(app)
}

/** The board shows no loss while all messages wait for the chat, whatever the dispatcher does. */
function checkChatOf(app: App, area: Area, { state, isOrdered }: ReturnType<typeof ownChatOf>): void {
  if (isOrdered) throw conflict(orderedText(area.name ?? projectLabel(app, area.projectId)))
  if (state === 'settled') throw conflict(settledText(area.name))
}

/** The chat tells its dispatcher what it discussed with the user, or one that handed over passes on what woke it. */
export function sendNote(app: App, actor: Actor, project: ProjectRow, body: string): DispatcherInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const area = ownArea(app, project, threadId)
    const label = areaLabel(app, area)
    const isFromDispatcher = threadId !== area.chat
    if (isFromDispatcher && !hasHandedOver(app, area, threadId)) {
      throw forbidden(`Only the orchestrator chat of ${label} can send a message to the dispatcher.`)
    }
    // The note of a dispatcher that handed over then goes to the chat.
    if (area.dispatcher === null && !isFromDispatcher) throw conflict(`${label} has no dispatcher.`)
    addNote(app, area, body, isFromDispatcher)
    // The change event wakes the outbox.
    app.db.changed('projects')
  })
  return dispatcherInfo(app, project, threadId)
}

function forbidden(message: string): AppError {
  return new AppError('forbidden', message)
}

import type { DispatcherInfo, HandOverInfo } from '../shared/types.ts'
import { busyAgentsBelow } from './agents.ts'
import { requireThread, type Actor, type App } from './app.ts'
import {
  areaOfCaller,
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
import { AppError, conflict } from './errors.ts'
import { currentDispatcher, hasHandedOver, insertDispatcher, reportReceivers, saveLoss } from './losses.ts'
import { handOverText } from './messages.ts'
import { addNote, isSendingTo, lastNotes, makeBoardMessagesDue, refreshChats } from './outbox.ts'
import { areaLabel, projectLabel, projectView, subProjectIn, threadRef, type ProjectRow } from './projects.ts'

/**
 * The background agent below the orchestrator chat that gets the messages of the board in its place, so that only the
 * user starts a turn of the chat.
 */

const MAX_NOTES = 10
const MAX_AGENTS = 5
const UNREADABLE = 'The board cannot read the threads of T3 Code'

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
    if (buffers === null) throw new AppError('unavailable', UNREADABLE)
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
  makeBoardMessagesDue(app, area.projectId)
  reportReceivers(app)
  app.log('info', 'dispatcher.changed', { ...logFieldsOf(area), thread: threadId })
}

/**
 * The dispatcher ends its work, so that a fresh one with an empty context can take over. Until that one registers, the
 * board keeps all messages. While an agent of the dispatcher works, T3 Code does not wake the buffer, so nothing would
 * start the next one.
 */
export function handOver(app: App, actor: Actor, project: ProjectRow): HandOverInfo {
  const threadId = requireThread(actor)
  app.db.tx(() => {
    const area = ownArea(app, project, threadId)
    if (area.dispatcher !== threadId) throw forbidden(`Only the dispatcher of ${areaLabel(app, area)} can hand over.`)
    if (hasHandedOver(app, area, threadId)) return
    checkNothingOpen(app, threadId)
    saveLoss(app, threadId, { reason: 'handed_over', since: now(), runId: null })
  })
  return { ...dispatcherInfo(app, project, threadId), instructions: handOverText(app.command) }
}

function checkNothingOpen(app: App, threadId: string): void {
  const busy = busyAgentsBelow(app, threadId, new Date())
  const own = app.t3db.openWorkOf(threadId)
  if (!busy || !own) throw new AppError('unavailable', UNREADABLE)
  if (busy.length > 0) {
    const titles = busy.slice(0, MAX_AGENTS).map((title) => `"${title}"`).join(', ')
    const more = busy.length > MAX_AGENTS ? ` and ${busy.length - MAX_AGENTS} more` : ''
    throw conflict(
      `These agents still work or wait: ${titles}${more}. End your turn with one short sentence. ` +
        'When the end of the last one wakes you, run this command again.',
    )
  }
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

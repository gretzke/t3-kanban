import type { Agent, AgentList, AgentState } from '../shared/types.ts'
import type { App } from './app.ts'
import { areaOf, areasWithChat, logFieldsOf, type Area, type AreaId } from './areas.ts'
import { AppError, messageOf } from './errors.ts'
import { cutToLine } from './input.ts'
import {
  canStall,
  countWake,
  currentDispatcher,
  goneLoss,
  hasWorkedSinceWake,
  isStarting,
  MAX_WAKES,
  nextLoss,
  reportReceivers,
  resetWakes,
  saveLoss,
  treeOf,
  type DispatcherRow,
  type DispatcherTree,
} from './losses.ts'
import { addStall, addWake, agentsNow, endLoss } from './outbox.ts'
import { threadRef, type ProjectRow } from './projects.ts'
import { isAwake, stallOf } from './stalls.ts'
import { ACTIVE_STATUSES, SchemaError, type T3Agent } from './t3-agents.ts'
import { agentsSince, renewalCommand } from './t3-db.ts'

/** The agents of the orchestrator chats, and the watch that finds the ones that stalled and the dispatchers that are lost. */

const MAX_TITLE = 100
const MAX_ENDED = 10
/** Longer than the longest usage limit, which is one week. */
const LIMIT_MS = 8 * 24 * 3_600_000
const KEPT_STALLS_MS = 30 * 24 * 3_600_000

/** Without all, only the agents that matter now and the last ended ones of the chat and of its dispatchers. */
export function listAgents(
  app: App,
  project: ProjectRow,
  time: Date,
  all: boolean,
  subProjectId: number | null = null,
): AgentList {
  const area = areaOf(app, project.id, subProjectId)
  const { chat: chatId } = area
  if (chatId === null) return { orchestrator: null, agents: [], more: 0 }
  const tree = treeOf(app, area)
  const agents = agentsOrError(app, chatId, agentsSince(time), tree.dispatcher)
    .filter((agent) => !tree.buffers.has(agent.threadId))
    .map((agent) => toAgent(agent, tree, time.getTime()))
    .filter((agent) => agent !== null)
    .sort((a, b) => Number(isAtWork(b)) - Number(isAtWork(a)) || b.lastActivityAt.localeCompare(a.lastActivityAt))
  const shown = all ? agents : withoutOldOnes(agents)
  return { orchestrator: threadRef(app, chatId), agents: shown, more: agents.length - shown.length }
}

/** The agents are in the order of the list, so the newest ended ones come first. */
function withoutOldOnes(agents: Agent[]): Agent[] {
  const isImportant = (agent: Agent) => isAtWork(agent) || agent.lostTask || agent.isDispatcher
  const ended = agents.filter((agent) => !isImportant(agent) && agent.parent === null).slice(0, MAX_ENDED)
  return agents.filter((agent) => isImportant(agent) || ended.includes(agent))
}

function agentsOrError(app: App, chatId: string, endedSince: string, dispatcherId: string | null): T3Agent[] {
  const agents = readableAgents(app, chatId, endedSince, dispatcherId)
  if (!agents) throw new AppError('unavailable', 'The board cannot read the agents of T3 Code')
  return agents
}

function readableAgents(app: App, rootId: string, endedSince: string, keptId: string | null): T3Agent[] | null {
  try {
    return app.t3db.readAgents(rootId, endedSince, keptId)
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error
    return null
  }
}

/** The titles of all agents below a thread that still work or will work again. Null if T3 Code cannot be read. */
export function busyAgentsBelow(app: App, threadId: string, time: Date): string[] | null {
  const agents = readableAgents(app, threadId, new Date(time.getTime() - LIMIT_MS).toISOString(), null)
  const recent = readableAgents(app, threadId, agentsSince(time), null)
  if (!agents || !recent) return null
  // An agent can start between the two reads, so only one of them has it.
  const busy = [
    ...agents.filter((agent) => waitsForLimit(agent, time.getTime())),
    ...recent.filter((agent) => isBusy(agent, time.getTime())),
  ]
  return [...new Map(busy.map(({ threadId: id, title }) => [id, cutToLine(title, MAX_TITLE)])).values()]
}

/** It works now, or it waits for something that starts it again. */
function isBusy(agent: T3Agent, time: number): boolean {
  return ACTIVE_STATUSES.includes(agent.run.status) || reasonToWait(agent, time) !== null
}

function isAtWork({ state }: Agent): boolean {
  return state === 'starting' || state === 'running' || state === 'waiting'
}

/** The title of the agent that started it. Null if the chat, a dispatcher or a buffer did. */
function parentTitleOf({ parentId, parentTitle }: T3Agent, tree: DispatcherTree): string | null {
  return parentTitle === null || tree.members.has(parentId) ? null : cutToLine(parentTitle, MAX_TITLE)
}

/** Null if it ended earlier and waits for nothing, except for the dispatcher. */
function toAgent(agent: T3Agent, tree: DispatcherTree, time: number): Agent | null {
  const { run } = agent
  const parentTitle = parentTitleOf(agent, tree)
  const waitsFor = reasonToWait(agent, time)
  const isDispatcher = agent.threadId === tree.dispatcher
  if (!agent.isRecent && !isBusy(agent, time) && !isDispatcher) return null
  const state = waitsFor === null ? stateOf(run.status) : 'waiting'
  return {
    threadId: agent.threadId,
    title: cutToLine(agent.title, MAX_TITLE),
    parent: parentTitle === null ? null : { threadId: agent.parentId, title: parentTitle },
    isDispatcher,
    model: agent.model,
    state,
    waitsFor,
    lostTask: state === 'completed' && agent.lostTasksAt !== null,
    lastActivityAt: agent.lastActivityAt,
    context: agent.context,
    cacheExpiresAt: agent.cacheExpiresAt,
    cacheWarm: agent.cacheExpiresAt === null ? null : Date.parse(agent.cacheExpiresAt) > time,
  }
}

function waitsForLimit({ limitResetAt }: T3Agent, time: number): boolean {
  return limitResetAt !== null && Date.parse(limitResetAt) > time
}

function reasonToWait(agent: T3Agent, time: number): Agent['waitsFor'] {
  if (agent.hasRequest || agent.run.status === 'waiting') return 'user'
  if (waitsForLimit(agent, time)) return 'limit'
  if (ACTIVE_STATUSES.includes(agent.run.status)) return null
  if (agent.isRecent && agent.hasBackgroundTask) return 'background'
  return agent.isActiveBelow ? 'agents' : null
}

function stateOf(status: string): AgentState {
  return status === 'queued' || status === 'preparing' ? 'starting' : (status as AgentState)
}

export interface AgentWatch {
  check(time: Date): void
}

export function createAgentWatch(app: App): AgentWatch {
  /** After a sleep of the Mac all agents look quiet. */
  function noteTime(time: number): void {
    if (!isAwake(app.agentWatch, time, app.config.timing)) app.agentWatch.awakeSince = time
    app.agentWatch.lastCheck = time
  }

  return {
    check(time) {
      noteTime(time.getTime())
      for (const area of areasWithChat(app)) {
        if (area.hidden) continue
        try {
          const agents = agentsNow(app, area.chat, area.dispatcher, time)
          checkDispatcher(app, area, agents, time.getTime())
          if (agents) saveStalls(app, area, agents, time)
        } catch (error) {
          app.log('error', 'agents.check', { ...logFieldsOf(area), error: messageOf(error) })
        }
      }
    },
  }
}

type WatchedArea = Area & { chat: string }

/** Also without the agents, if the watch for stalls is off. */
function checkDispatcher(app: App, area: WatchedArea, agents: T3Agent[] | null, time: number): void {
  const dispatcher = area.dispatcher === null ? undefined : currentDispatcher(app, area.dispatcher)
  if (!dispatcher) return
  // No turn ends a handover, so it does not matter whether the board can read the last one.
  if (dispatcher.lost_reason === 'handed_over') return app.db.tx(() => takeBackHandover(app, area, dispatcher, time))
  const turn = app.t3db.lastTurn(dispatcher.thread_id)
  if (!turn) return
  const agent = agents?.find(({ threadId }) => threadId === dispatcher.thread_id)
  const { awakeSince } = app.agentWatch
  const { timing } = app.config
  // Both reads have their own moment, and a new run can start between them.
  const stall = agent && agent.run.id === turn.run?.id ? stallOf(agent, time, awakeSince, timing) : null
  const hasWorked = dispatcher.wakes > 0 && hasWorkedSinceWake(app, dispatcher)
  // Without it the board does not know which failures the wakes were for.
  if (hasWorked === null) return
  app.db.tx(() => {
    if (hasWorked) resetWakes(app, area, dispatcher.thread_id)
    const loss = nextLoss(dispatcher, turn, stall, time, awakeSince, timing)
    if (loss === 'back') endLoss(app, dispatcher)
    else if (loss && loss !== 'wait') saveLoss(app, dispatcher.thread_id, loss)
    const current = currentDispatcher(app, dispatcher.thread_id)!
    if (current.lost_reason === null) return
    if (loss !== 'wait') wakeAfterFailure(app, area, current, time)
    // The time alone changes what the board shows of a start.
    if (current.wake_id !== null || current.alert_id !== null) reportReceivers(app)
  })
}

/** The time in which somebody else can start the dispatcher, or the next one can register. It does not pass in a sleep. */
function isQuiet(app: App, { lost_since: since }: DispatcherRow, time: number): boolean {
  return time - Math.max(Date.parse(since!), app.agentWatch.awakeSince) >= app.config.timing.dispatcherLostMs
}

/** A message to the dispatcher of a settled chat could only wait. */
function canWake(app: App, area: WatchedArea): boolean {
  return app.t3db.chatState(area.chat) !== 'settled'
}

/** No next dispatcher registered in time, so the one that handed over is the dispatcher again. */
function takeBackHandover(app: App, area: WatchedArea, dispatcher: DispatcherRow, time: number): void {
  if (!isQuiet(app, dispatcher, time)) return
  const { thread_id: id } = dispatcher
  if (app.t3db.chatState(id) === 'gone') return saveLoss(app, id, goneLoss(app.t3db.lastTurn(id)))
  if (!canWake(app, area)) return
  const driver = app.t3db.driverOf(id)
  // The next check can read it.
  if (driver === undefined) return
  endLoss(app, dispatcher)
  addWake(app, area, id, 'no_successor', renewalCommand(driver))
}

/** The context stays, because it has work that is in no ticket yet. */
function wakeAfterFailure(app: App, area: WatchedArea, dispatcher: DispatcherRow, time: number): void {
  const { thread_id: id, lost_reason: reason, wakes, wake_id: wakeId } = dispatcher
  if (reason !== 'failed' || wakes >= MAX_WAKES || isStarting(app, wakeId, time)) return
  if (!isQuiet(app, dispatcher, time) || !canWake(app, area)) return
  countWake(app, id)
  addWake(app, area, id, 'failed', null)
}

function saveStalls(app: App, area: WatchedArea, agents: T3Agent[], time: Date): void {
  // A stall of an archived chat would be saved and dropped in each check. The one of a settled chat could only wait.
  const state = app.t3db.chatState(area.chat)
  if (state === 'gone' || state === 'settled') return
  const tree = treeOf(app, area)
  app.db.tx(() => {
    for (const agent of agents) {
      const stall = stallOf(agent, time.getTime(), app.agentWatch.awakeSince, app.config.timing)
      if (!stall || !canStall(tree, agent.threadId, stall.kind) || isKnown(app, agent.run.id, stall.since)) continue
      addStall(app, area, {
        ...stall,
        thread_id: agent.threadId,
        run_id: agent.run.id,
        chat_id: area.chat,
        title: cutToLine(agent.title, MAX_TITLE),
        parent_title: parentTitleOf(agent, tree),
      })
    }
    forgetOldStalls(app, area, agents, time)
  })
}

/** The last activity can go back, for example after an agent below it was archived. That is no new stall. */
function isKnown(app: App, runId: string, since: string): boolean {
  return app.db.get('SELECT 1 FROM agent_stalls WHERE run_id = ? AND since >= ?', runId, since) !== undefined
}

function forgetOldStalls(app: App, { projectId, subProjectId }: AreaId, agents: T3Agent[], time: Date): void {
  app.db.run(
    `DELETE FROM agent_stalls WHERE created_at < ? AND run_id NOT IN (SELECT value FROM json_each(?))
       AND message_id IN (SELECT id FROM messages WHERE project_id = ? AND sub_project_id IS ?)`,
    new Date(time.getTime() - KEPT_STALLS_MS).toISOString(),
    JSON.stringify(agents.map(({ run }) => run.id)),
    projectId,
    subProjectId,
  )
}

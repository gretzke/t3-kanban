import type { Agent, AgentList, AgentState } from '../shared/types.ts'
import type { App } from './app.ts'
import { AppError, messageOf } from './errors.ts'
import { cutToLine } from './input.ts'
import { addStall, turnOffWatch } from './outbox.ts'
import { threadRef, type ProjectRow } from './projects.ts'
import { isAwake, stallOf } from './stalls.ts'
import { ACTIVE_STATUSES, SchemaError, type T3Agent } from './t3-agents.ts'
import { agentsSince } from './t3-db.ts'

/** The agents of the orchestrator chats, and the watch that finds the ones that stalled. */

const MAX_TITLE = 100
const MAX_ENDED = 10
const KEPT_STALLS_MS = 30 * 24 * 3_600_000

/** Without all, only the agents that matter now and the last ended ones that the chat itself started. */
export function listAgents(app: App, project: ProjectRow, time: Date, all: boolean): AgentList {
  const chatId = project.orchestrator_thread_id
  if (chatId === null) return { orchestrator: null, agents: [], more: 0 }
  const agents = agentsOrError(app, chatId, agentsSince(time))
    .map((agent) => toAgent(agent, time.getTime()))
    .filter((agent) => agent !== null)
    .sort((a, b) => Number(isAtWork(b)) - Number(isAtWork(a)) || b.lastActivityAt.localeCompare(a.lastActivityAt))
  const shown = all ? agents : withoutOldOnes(agents)
  return { orchestrator: threadRef(app, chatId), agents: shown, more: agents.length - shown.length }
}

/** The agents are in the order of the list, so the newest ended ones come first. */
function withoutOldOnes(agents: Agent[]): Agent[] {
  const isImportant = (agent: Agent) => isAtWork(agent) || agent.lostTask
  const ended = agents.filter((agent) => !isImportant(agent) && agent.parent === null).slice(0, MAX_ENDED)
  return agents.filter((agent) => isImportant(agent) || ended.includes(agent))
}

function agentsOrError(app: App, chatId: string, endedSince: string): T3Agent[] {
  let agents: T3Agent[] | null = null
  try {
    agents = app.t3db.readAgents(chatId, endedSince)
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error
  }
  if (!agents) throw new AppError('unavailable', 'The board cannot read the agents of T3 Code')
  return agents
}

function isAtWork({ state }: Agent): boolean {
  return state === 'starting' || state === 'running' || state === 'waiting'
}

/** Null if it ended earlier and waits for nothing. */
function toAgent(agent: T3Agent, time: number): Agent | null {
  const { run, parentTitle } = agent
  const waitsFor = reasonToWait(agent, time)
  if (!agent.isRecent && waitsFor === null) return null
  const state = waitsFor === null ? stateOf(run.status) : 'waiting'
  return {
    threadId: agent.threadId,
    title: cutToLine(agent.title, MAX_TITLE),
    parent: parentTitle === null ? null : { threadId: agent.parentId, title: cutToLine(parentTitle, MAX_TITLE) },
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

function reasonToWait(agent: T3Agent, time: number): Agent['waitsFor'] {
  if (agent.hasRequest || agent.run.status === 'waiting') return 'user'
  if (agent.limitResetAt !== null && Date.parse(agent.limitResetAt) > time) return 'limit'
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
      for (const project of watchedProjects(app)) {
        if (app.agentWatch.isOff) return
        try {
          saveStalls(app, project, time)
        } catch (error) {
          if (error instanceof SchemaError) turnOffWatch(app, error)
          else app.log('error', 'agents.check', { project: project.id, error: messageOf(error) })
        }
      }
    },
  }
}

type WatchedProject = Pick<ProjectRow, 'id'> & { chat: string }

function watchedProjects(app: App): WatchedProject[] {
  return app.db.all<WatchedProject>(
    `SELECT id, orchestrator_thread_id AS chat FROM projects
     WHERE hidden = 0 AND orchestrator_thread_id IS NOT NULL ORDER BY id`,
  )
}

function saveStalls(app: App, project: WatchedProject, time: Date): void {
  const agents = app.t3db.readAgents(project.chat, agentsSince(time))
  // An archived chat gets no message, so a stall would be saved and dropped in each check.
  if (!agents || app.t3db.chatState(project.chat) === 'gone') return
  app.db.tx(() => {
    for (const agent of agents) {
      const stall = stallOf(agent, time.getTime(), app.agentWatch.awakeSince, app.config.timing)
      if (!stall || isKnown(app, agent.run.id, stall.since)) continue
      addStall(app, project.id, {
        ...stall,
        thread_id: agent.threadId,
        run_id: agent.run.id,
        chat_id: project.chat,
        title: cutToLine(agent.title, MAX_TITLE),
        parent_title: agent.parentTitle === null ? null : cutToLine(agent.parentTitle, MAX_TITLE),
      })
    }
    forgetOldStalls(app, project.id, agents, time)
  })
}

/** The last activity can go back, for example after an agent below it was archived. That is no new stall. */
function isKnown(app: App, runId: string, since: string): boolean {
  return app.db.get('SELECT 1 FROM agent_stalls WHERE run_id = ? AND since >= ?', runId, since) !== undefined
}

function forgetOldStalls(app: App, projectId: string, agents: T3Agent[], time: Date): void {
  app.db.run(
    `DELETE FROM agent_stalls WHERE created_at < ? AND run_id NOT IN (SELECT value FROM json_each(?))
       AND message_id IN (SELECT id FROM messages WHERE project_id = ?)`,
    new Date(time.getTime() - KEPT_STALLS_MS).toISOString(),
    JSON.stringify(agents.map(({ run }) => run.id)),
    projectId,
  )
}

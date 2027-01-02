import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Agent } from '../shared/types.ts'

/** The agents below a chat, from the internal database of T3 Code. */

export const ACTIVE_STATUSES = ['queued', 'preparing', 'starting', 'running', 'waiting']
const STATUSES = [...ACTIVE_STATUSES, 'completed', 'failed', 'interrupted', 'cancelled', 'rolled_back']
export const WAITS_FOR_START = ['queued', 'preparing', 'starting']

/** T3 Code changed its database, so the board cannot tell what the agents do. */
export class SchemaError extends Error {}

/** An agent below a chat, with what T3 Code tells about it. All times are ISO texts. */
export interface T3Agent {
  threadId: string
  parentId: string
  /** Null if the chat started it. The parent itself can be archived. */
  parentTitle: string | null
  title: string
  model: string | null
  run: { id: string; status: string; startedAt: string | null; completedAt: string | null }
  /** Of the agent and of all threads below it. */
  lastActivityAt: string
  /** A pending runtime request or a link request that waits. */
  hasRequest: boolean
  /** Of `limitRecovery`, only if it belongs to the current run. */
  limitResetAt: string | null
  /** Its run is active, or it ended at or after `endedSince`. The only place of this rule. */
  isRecent: boolean
  /** An item of the run that works, or an open background task. */
  hasOpenWork: boolean
  hasBackgroundTask: boolean
  /** When the tasks for which the agent ended its turn were gone, without a new run and without a stop. */
  lostTasksAt: string | null
  /** A thread below it has a pending request, open work or a run that waits. */
  isBusyBelow: boolean
  /** A thread below it has an active run or an open background task. */
  isActiveBelow: boolean
  /** Null if T3 Code does not tell it. compactAt is the size at which the provider compacts the context. */
  context: { usedTokens: number; maxTokens: number; compactAt: number | null } | null
  cacheExpiresAt: string | null
}

/** It works now, or it waits for something that starts it again. */
export function isAgentBusy(agent: T3Agent, time: number): boolean {
  return ACTIVE_STATUSES.includes(agent.run.status) || reasonToWait(agent, time) !== null
}

export function waitsForLimit({ limitResetAt }: T3Agent, time: number): boolean {
  return limitResetAt !== null && Date.parse(limitResetAt) > time
}

export function reasonToWait(agent: T3Agent, time: number): Agent['waitsFor'] {
  if (agent.hasRequest || agent.run.status === 'waiting') return 'user'
  if (waitsForLimit(agent, time)) return 'limit'
  if (ACTIVE_STATUSES.includes(agent.run.status)) return null
  if (agent.isRecent && agent.hasBackgroundTask) return 'background'
  return agent.isActiveBelow ? 'agents' : null
}

export type Row = Record<string, unknown>

/** The expression of an index of T3 Code. It must stay the same text. */
const ROOT = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END"
const RUN = `SELECT run_id AS id, status, requested_at, completed_at,
    json_extract(payload_json, '$.startedAt') AS started_at,
    json_extract(payload_json, '$.modelSelection.model') AS model
  FROM orchestration_v2_projection_runs`

export const AGENT_QUERIES = {
  threads: `SELECT thread_id AS id, title, active_provider_thread_id AS provider_thread,
      archived_at IS NOT NULL OR deleted_at IS NOT NULL AS gone,
      json_extract(payload_json, '$.lineage.parentThreadId') AS parent,
      json_extract(payload_json, '$.lineage.relationshipToParent') AS relationship,
      json_extract(payload_json, '$.limitRecovery.runId') AS limit_run,
      json_extract(payload_json, '$.limitRecovery.resetAt') AS limit_reset
    FROM orchestration_v2_projection_threads
    WHERE ${ROOT} = COALESCE(
      (SELECT ${ROOT} FROM orchestration_v2_projection_threads WHERE thread_id = :chat), :chat)`,
  /** A run in the queue can keep a smaller number than the one that works, until it starts. */
  activeRun: `${RUN} WHERE thread_id = ? AND status IN (${ACTIVE_STATUSES.map((status) => `'${status}'`).join(', ')})
    ORDER BY status = 'queued', ordinal LIMIT 1`,
  lastRun: `${RUN} WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`,
  /** Not only of the run before, because the numbers do not tell which one ended last. */
  lastEnd: `SELECT MAX(completed_at) AS at FROM (SELECT completed_at FROM orchestration_v2_projection_runs
    WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 50)`,
  activity: `SELECT MAX(updated_at) AS at FROM (SELECT updated_at FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 50)`,
  /** A thread without a run has items without one. */
  openItem: `SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ? AND run_id IS ? AND type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status IN ('pending', 'running', 'waiting') LIMIT 1`,
  stop: `SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ? AND run_id = ? AND type = 'run_interrupt_request' LIMIT 1`,
  request: `SELECT 1 FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = ? AND status = 'pending' LIMIT 1`,
  linkRequest: `SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ? AND type = 'link_request' AND status = 'waiting' LIMIT 1`,
  providerThread: `SELECT updated_at, json_type(payload_json, '$.pendingBackgroundTasks') AS tasks_type,
      json_array_length(payload_json, '$.pendingBackgroundTasks') AS tasks
    FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ? LIMIT 1`,
  /** All events, newest first, because the reader stops early. It reads the JSON only of those about a provider thread. */
  taskEvents: `SELECT occurred_at,
      CASE WHEN event_type = 'provider-thread.updated' THEN json_extract(payload_json, '$.id') END AS provider_thread,
      CASE WHEN event_type = 'provider-thread.updated'
        THEN json_type(payload_json, '$.pendingBackgroundTasks') END AS tasks_type,
      CASE WHEN event_type = 'provider-thread.updated'
        THEN json_array_length(payload_json, '$.pendingBackgroundTasks') END AS tasks
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ? ORDER BY sequence DESC`,
  lastTurn: `SELECT json_extract(payload_json, '$.tokenUsage.usedTokens') AS used,
      json_extract(payload_json, '$.tokenUsage.maxTokens') AS max,
      json_extract(payload_json, '$.tokenUsage.autoCompactThreshold') AS compact_at,
      json_extract(payload_json, '$.tokenUsage.promptCacheExpiresAt') AS cache_expires
    FROM orchestration_v2_projection_provider_turns
    WHERE provider_thread_id = ? ORDER BY ordinal DESC LIMIT 1`,
}

type Queries = Record<keyof typeof AGENT_QUERIES, StatementSync>

interface Run {
  id: string
  status: string
  isActive: boolean
  requestedAt: string
  startedAt: string | null
  completedAt: string | null
  model: string | null
}

interface Thread {
  id: string
  title: string
  parentId: string | null
  isSubagent: boolean
  isGone: boolean
  providerThreadId: string | null
  limitRunId: string | null
  limitResetAt: string | null
}

/** A thread that can matter now, with its own state. */
interface Facts {
  activityAt: string | null
  hasRequest: boolean
  hasOpenItem: boolean
  hasTask: boolean
  providerUpdatedAt: string | null
}

interface Below {
  activityAt: string | null
  isBusy: boolean
  isActive: boolean
}

/**
 * All agents of the chat that work, or whose last run ended later than endedSince, or that have such a thread below,
 * and the one with the id keptId.
 */
export function agentsBelow(
  database: DatabaseSync,
  chatId: string,
  endedSince: string,
  keptId: string | null,
): T3Agent[] {
  try {
    // One view of the data for all queries, because T3 Code writes at the same time.
    database.exec('BEGIN')
    requireIndexes(database, AGENT_QUERIES)
    return new AgentReader(database, chatId, endedSince, keptId).read()
  } catch (error) {
    throw isMissing(error) ? new SchemaError((error as Error).message) : error
  }
}

function isMissing(error: unknown): boolean {
  const { errcode, message } = error as Error & { errcode?: number }
  return errcode === 1 && /no such (table|column)/.test(message)
}

/** The database has many gigabytes. Without the index of a query the board would read all of a table each minute. */
export function requireIndexes(database: DatabaseSync, queries: Record<string, string>): void {
  for (const [name, query] of Object.entries(queries)) {
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]
    // A sort reads all events of a thread before the first one. A sort of a few runs is fine.
    const isSlow = (detail: string) =>
      detail.startsWith('SCAN orchestration_') || (name === 'taskEvents' && detail === 'USE TEMP B-TREE FOR ORDER BY')
    const slow = plan.find(({ detail }) => isSlow(detail))
    if (slow) throw new SchemaError(`No index for the query ${name}: ${slow.detail}`)
  }
}

class AgentReader {
  readonly #queries: Queries
  readonly #chatId: string
  readonly #endedSince: string
  readonly #keptId: string | null
  readonly #threads: Map<string, Thread>
  readonly #children = new Map<string, Thread[]>()
  readonly #agents: T3Agent[] = []

  constructor(database: DatabaseSync, chatId: string, endedSince: string, keptId: string | null) {
    const prepared = Object.entries(AGENT_QUERIES).map(([name, query]) => [name, database.prepare(query)])
    this.#queries = Object.fromEntries(prepared) as Queries
    this.#chatId = chatId
    this.#endedSince = endedSince
    this.#keptId = keptId
    const threads = (this.#queries.threads.all({ chat: chatId }) as Row[]).map(toThread)
    this.#threads = new Map(threads.map((thread) => [thread.id, thread]))
    for (const thread of threads) {
      // A fork is a chat of its own, and its agents are not those of this one.
      if (thread.parentId === null || !thread.isSubagent || thread.id === chatId) continue
      const siblings = this.#children.get(thread.parentId)
      if (siblings) siblings.push(thread)
      else this.#children.set(thread.parentId, [thread])
    }
  }

  read(): T3Agent[] {
    this.#visitBelow(this.#chatId)
    return this.#agents
  }

  /** Adds the agents below a thread to the list. Null if none of the threads there matters. */
  #visitBelow(threadId: string): Below | null {
    const all = (this.#children.get(threadId) ?? []).map((thread) => this.#visit(thread))
    const found = all.filter((below) => below !== null)
    return found.length === 0 ? null : found.reduce(merge)
  }

  #visit(thread: Thread): Below | null {
    const below = this.#visitBelow(thread.id)
    if (thread.isGone) return below
    const run = this.#currentRun(thread.id)
    const isRecent = this.#isRecent(thread, run)
    const isKept = thread.id === this.#keptId
    if (!isRecent && !isKept && (run === null || below === null)) return below
    const facts = this.#factsOf(thread, run)
    if (run) this.#agents.push(this.#toAgent(thread, run, isRecent, facts, below))
    // T3 Code can forget to close the task of a thread that ended long ago.
    const hasTask = facts.hasTask && isRecent
    const own = {
      activityAt: facts.activityAt,
      isBusy: facts.hasRequest || facts.hasOpenItem || hasTask || run?.status === 'waiting',
      isActive: run?.isActive === true || hasTask,
    }
    return below ? merge(own, below) : own
  }

  #isRecent(thread: Thread, run: Run | null): boolean {
    if (run?.isActive) return true
    const endedAt = run ? run.completedAt : this.#activityOf(thread)
    return endedAt !== null && endedAt >= this.#endedSince
  }

  #activityOf(thread: Thread): string | null {
    return optionalTime(this.#queries.activity.get(thread.id) as Row, 'at')
  }

  #currentRun(threadId: string): Run | null {
    const last = toRun(this.#queries.lastRun.get(threadId))
    return toRun(this.#queries.activeRun.get(threadId)) ?? last
  }

  #factsOf(thread: Thread, run: Run | null): Facts {
    const provider =
      thread.providerThreadId === null ? undefined : (this.#queries.providerThread.get(thread.providerThreadId) as Row)
    return {
      activityAt: this.#activityOf(thread),
      hasRequest:
        this.#queries.request.get(thread.id) !== undefined || this.#queries.linkRequest.get(thread.id) !== undefined,
      hasOpenItem: this.#queries.openItem.get(thread.id, run?.id ?? null) !== undefined,
      hasTask: provider !== undefined && hasTasks(provider),
      providerUpdatedAt: provider === undefined ? null : time(provider, 'updated_at'),
    }
  }

  #toAgent(thread: Thread, run: Run, isRecent: boolean, facts: Facts, below: Below | null): T3Agent {
    const turn = thread.providerThreadId === null ? undefined : this.#queries.lastTurn.get(thread.providerThreadId)
    return {
      threadId: thread.id,
      parentId: thread.parentId!,
      parentTitle: thread.parentId === this.#chatId ? null : this.#threads.get(thread.parentId!)!.title,
      title: thread.title,
      model: run.model,
      run: { id: run.id, status: run.status, startedAt: run.startedAt, completedAt: run.completedAt },
      lastActivityAt: this.#lastActivity(thread, run, facts, below),
      hasRequest: facts.hasRequest,
      limitResetAt: thread.limitRunId === run.id ? thread.limitResetAt : null,
      isRecent,
      hasOpenWork: facts.hasOpenItem || facts.hasTask,
      hasBackgroundTask: facts.hasTask,
      lostTasksAt: this.#lostTasksAt(thread, run, facts),
      isBusyBelow: below?.isBusy ?? false,
      isActiveBelow: below?.isActive ?? false,
      context: turn ? contextOf(turn as Row) : null,
      cacheExpiresAt: turn ? optionalTime(turn as Row, 'cache_expires') : null,
    }
  }

  #lastActivity(thread: Thread, run: Run, facts: Facts, below: Below | null): string {
    if (WAITS_FOR_START.includes(run.status)) {
      return newest(run.requestedAt, optionalTime(this.#queries.lastEnd.get(thread.id) as Row, 'at'))
    }
    return newest(run.startedAt ?? run.requestedAt, facts.activityAt, below?.activityAt ?? null)
  }

  /** The list of tasks has no history, so this looks at the events since the end of the run. */
  #lostTasksAt(thread: Thread, run: Run, facts: Facts): string | null {
    const { completedAt } = run
    if (run.status !== 'completed' || completedAt === null || facts.hasTask) return null
    if (facts.providerUpdatedAt === null || facts.providerUpdatedAt <= completedAt) return null
    let emptySince: string | null = null
    for (const event of this.#queries.taskEvents.iterate(thread.id) as Iterable<Row>) {
      const at = time(event, 'occurred_at')
      if (at < completedAt) return null
      if (event.provider_thread !== thread.providerThreadId) continue
      if (hasTasks(event)) {
        const isStopped = this.#queries.stop.get(thread.id, run.id) !== undefined
        return isStopped ? null : emptySince
      }
      emptySince = at
    }
    return null
  }
}

function merge(one: Below, other: Below): Below {
  return {
    activityAt: one.activityAt === null ? other.activityAt : newest(one.activityAt, other.activityAt),
    isBusy: one.isBusy || other.isBusy,
    isActive: one.isActive || other.isActive,
  }
}

function toThread(row: Row): Thread {
  return {
    id: text(row, 'id'),
    title: text(row, 'title'),
    parentId: optionalText(row, 'parent'),
    isSubagent: optionalText(row, 'relationship') === 'subagent',
    isGone: row.gone === 1,
    providerThreadId: optionalText(row, 'provider_thread'),
    limitRunId: optionalText(row, 'limit_run'),
    limitResetAt: optionalTime(row, 'limit_reset'),
  }
}

export function toRun(found: unknown): Run | null {
  if (found === undefined) return null
  const row = found as Row
  const status = text(row, 'status')
  if (!STATUSES.includes(status)) throw new SchemaError(`Unknown run status ${JSON.stringify(status)}`)
  return {
    id: text(row, 'id'),
    status,
    isActive: ACTIVE_STATUSES.includes(status),
    requestedAt: time(row, 'requested_at'),
    startedAt: optionalTime(row, 'started_at'),
    completedAt: optionalTime(row, 'completed_at'),
    model: optionalText(row, 'model'),
  }
}

export function contextOf(turn: Row): T3Agent['context'] {
  const usedTokens = optionalNumber(turn, 'used')
  const maxTokens = optionalNumber(turn, 'max')
  if (usedTokens === null || !maxTokens) return null
  return { usedTokens, maxTokens, compactAt: optionalNumber(turn, 'compact_at') }
}

/** Some providers never have the list. */
export function hasTasks(row: Row): boolean {
  if (row.tasks_type === null) return false
  if (row.tasks_type !== 'array') return wrong('pendingBackgroundTasks')
  return (row.tasks as number) > 0
}

function newest(first: string, ...others: (string | null)[]): string {
  return others.reduce<string>((latest, at) => (at !== null && at > latest ? at : latest), first)
}

function wrong(name: string): never {
  throw new SchemaError(`Unexpected value of ${name}`)
}

function text(row: Row, name: string): string {
  return optionalText(row, name) ?? wrong(name)
}

function optionalText(row: Row, name: string): string | null {
  const value = row[name]
  return value === null || typeof value === 'string' ? value : wrong(name)
}

function optionalNumber(row: Row, name: string): number | null {
  const value = row[name]
  return value === null || typeof value === 'number' ? value : wrong(name)
}

function time(row: Row, name: string): string {
  return optionalTime(row, name) ?? wrong(name)
}

/** All in the same form, so that two texts compare as times. */
export function optionalTime(row: Row, name: string): string | null {
  const value = optionalText(row, name)
  if (value === null) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? wrong(name) : new Date(parsed).toISOString()
}

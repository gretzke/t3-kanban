import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { messageOf } from './errors.ts'
import type { Log } from './log.ts'
import { ACTIVE_STATUSES, AGENT_QUERIES, agentsBelow, SchemaError, type T3Agent } from './t3-agents.ts'
import { isThreadId } from './t3-cli.ts'

const LOG_INTERVAL_MS = 3_600_000
const CLOCK_TOLERANCE_MS = 5000

export interface T3Project {
  project_id: string
  title: string
  workspace_root: string
  project_icon_json: string | null
  archived_at: string | null
  deleted_at: string | null
}

/** The turn that got a message, or the last one with which T3 Code continued it. */
export interface Turn {
  status: string
  endedAt: string | null
  /** False if it ended in the queue. */
  hasStarted: boolean
  /** The user stopped it. */
  isStopped: boolean
  /** T3 Code plans to continue it after a usage limit. */
  willResume: boolean
  /** End of the usage limit at which it failed. */
  resetAt: string | null
}

/** The state of a thread and of its active run, or else of its last one. */
export interface LastTurn {
  /** When it was archived or deleted. */
  goneAt: string | null
  run: { id: string; status: string; endedAt: string | null } | null
  /** Somebody stopped the run. */
  isStopped: boolean
  /** End of the usage limit at which the run failed. */
  resetAt: string | null
  /** Of the thread itself, without the agents below it. */
  lastActivityAt: string | null
}

const MAX_LEVELS = 50

export const THREAD_QUERIES = {
  /** The parents of a thread, nearest first. It ends at the chat, or at a step that is not from a subagent. */
  above: `WITH RECURSIVE above (id, level) AS (
      SELECT json_extract(payload_json, '$.lineage.parentThreadId'), 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = :thread AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      UNION ALL
      SELECT json_extract(payload_json, '$.lineage.parentThreadId'), level + 1
      FROM above CROSS JOIN orchestration_v2_projection_threads ON thread_id = above.id
      WHERE above.id <> :chat AND level < ${MAX_LEVELS}
        AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent')
    SELECT id FROM above ORDER BY level`,
  gone: `SELECT COALESCE(archived_at, deleted_at) AS at FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
  activeRun: AGENT_QUERIES.activeRun,
  lastRun: AGENT_QUERIES.lastRun,
  activity: AGENT_QUERIES.activity,
  /** How a run ended. */
  end: `SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items
         WHERE thread_id = :thread AND run_id = :run AND type = 'run_interrupt_request') AS stopped,
       EXISTS (SELECT 1 FROM orchestration_v2_projection_threads
         WHERE thread_id = :thread AND json_extract(payload_json, '$.limitRecovery.runId') = :run
           AND json_extract(payload_json, '$.limitRecovery.autoResume') = 1) AS resumes,
       (SELECT CASE WHEN json_extract(payload_json, '$.failure.class') = 'usage_limit'
           THEN json_extract(payload_json, '$.failure.resetAt') END
         FROM orchestration_v2_projection_turn_items
         WHERE thread_id = :thread AND run_id = :run AND type = 'error' AND status = 'failed'
         ORDER BY updated_at DESC, ordinal DESC LIMIT 1) AS reset_at`,
}

interface EndRow {
  stopped: number
  resumes: number
  reset_at: string | null
}

interface RunRow {
  id: string
  status: string
  started_at: string | null
  completed_at: string | null
  continued: string | null
  message_id: string | null
}

/** From when to look for the effect of a call that started at this time. */
export function searchStart(startedAt: string): string {
  return new Date(Date.parse(startedAt) - CLOCK_TOLERANCE_MS).toISOString()
}

/** Agents that ended before are of no interest any more. */
export function agentsSince(time: Date): string {
  return new Date(time.getTime() - 24 * 3_600_000).toISOString()
}

/** Read-only view of the internal database of T3 Code. Null means that the database cannot be read. */
export class T3Db {
  readonly #file: string
  readonly #log: Log
  #lastLogAt = 0

  constructor(file: string, log: Log) {
    this.#file = file
    this.#log = log
  }

  readProjects(): T3Project[] | null {
    return this.#read<T3Project>(
      `SELECT project_id, title, workspace_root, project_icon_json, archived_at, deleted_at
       FROM projection_projects`,
    )
  }

  /** Also finds a message that waits in the queue of a busy thread. `t3 thread show` hides those. */
  hasUserMessage(threadId: string, ref: string, since: string): boolean | null {
    const rows = this.#read<{ found: number }>(
      `SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
         WHERE thread_id = ? AND created_at >= ? AND role = 'user' AND instr(payload_json, ?) > 0) AS found`,
      threadId,
      since,
      ref,
    )
    return rows && rows[0]?.found === 1
  }

  /** Null also if the thread is not in the database. */
  chatState(threadId: string): 'live' | 'gone' | null {
    const row = this.#read<{ gone: number }>(
      `SELECT archived_at IS NOT NULL OR deleted_at IS NOT NULL AS gone
       FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
      threadId,
    )?.[0]
    return row ? (row.gone ? 'gone' : 'live') : null
  }

  /** The turn of the message with the reference. */
  turnOf(threadId: string, ref: string, since: string): Turn | 'none' | null {
    const runs = this.#read<RunRow>(
      `SELECT run_id AS id, status, completed_at, json_extract(payload_json, '$.startedAt') AS started_at,
         json_extract(payload_json, '$.restartContinuationOfRunId') AS continued,
         json_extract(payload_json, '$.userMessageId') AS message_id
       FROM orchestration_v2_projection_runs
       WHERE thread_id = :thread AND ordinal >= (
         SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = (
           SELECT run_id FROM orchestration_v2_projection_messages
           WHERE thread_id = :thread AND created_at >= :since AND role = 'user' AND instr(payload_json, :ref) > 0
           ORDER BY created_at LIMIT 1))
       ORDER BY ordinal`,
      { thread: threadId, since, ref },
    )
    if (!runs) return null
    const [first, ...later] = runs
    if (!first) return 'none'
    const last = later.reduce((run, next) => (continues(threadId, next, run) ? next : run), first)
    const details = this.#read<EndRow>(THREAD_QUERIES.end, { thread: threadId, run: last.id })?.[0]
    if (!details) return null
    return {
      status: last.status,
      endedAt: last.completed_at,
      hasStarted: last.started_at !== null,
      isStopped: details.stopped === 1,
      willResume: details.resumes === 1,
      resetAt: details.reset_at,
    }
  }

  /** Null if it cannot be read, or if the thread is not in the database. */
  lastTurn(threadId: string): LastTurn | null {
    return this.#use((database) => {
      // One view of the data for all queries, because T3 Code writes at the same time.
      database.exec('BEGIN')
      const get = <T>(query: string, ...values: SQLInputValue[] | [Record<string, SQLInputValue>]) =>
        database.prepare(query).get(...(values as SQLInputValue[])) as T | undefined
      const gone = get<{ at: string | null }>(THREAD_QUERIES.gone, threadId)
      if (!gone) return null
      const run =
        get<RunRow>(THREAD_QUERIES.activeRun, threadId) ?? get<RunRow>(THREAD_QUERIES.lastRun, threadId)
      const end = run && get<EndRow>(THREAD_QUERIES.end, { thread: threadId, run: run.id })
      return {
        goneAt: gone.at,
        run: run ? { id: run.id, status: run.status, endedAt: run.completed_at } : null,
        isStopped: end?.stopped === 1,
        resetAt: end?.reset_at ?? null,
        lastActivityAt: get<{ at: string | null }>(THREAD_QUERIES.activity, threadId)!.at,
      }
    })
  }

  /**
   * The threads between a thread and the chat above it, nearest first. 'outside' if the thread is not an agent below
   * the chat. Null if it cannot be read.
   */
  threadsAbove(threadId: string, chatId: string): string[] | 'outside' | null {
    const rows = this.#read<{ id: string }>(THREAD_QUERIES.above, { thread: threadId, chat: chatId })
    if (!rows) return null
    const ids = rows.map(({ id }) => id)
    return ids.pop() === chatId ? ids : 'outside'
  }

  hasActiveTurn(threadId: string): boolean | null {
    const rows = this.#read<{ active: number }>(
      `SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
         WHERE thread_id = ? AND status IN (${ACTIVE_STATUSES.map((status) => `'${status}'`).join(', ')})) AS active`,
      threadId,
    )
    return rows && rows[0]?.active === 1
  }

  /** The thread that a call started with this message. Null if there is none, undefined if the database cannot be read. */
  findThread(projectId: string, ref: string, since: string): { id: string; isLive: boolean } | null | undefined {
    const rows = this.#read<{ id: string; live: number }>(
      `SELECT thread_id AS id, archived_at IS NULL AND deleted_at IS NULL AS live
       FROM orchestration_v2_projection_threads AS t
       WHERE project_id = :project AND updated_at >= :since AND created_at >= :since
         AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
           WHERE thread_id = t.thread_id AND created_at >= :since AND role = 'user' AND instr(payload_json, :ref) > 0)
       ORDER BY created_at LIMIT 1`,
      { project: projectId, since, ref },
    )
    if (!rows) return undefined
    const [thread] = rows
    return thread && isThreadId(thread.id) ? { id: thread.id, isLive: thread.live === 1 } : null
  }

  /** Throws a SchemaError if T3 Code changed its database. All times are ISO texts. The thread keptId is always there. */
  readAgents(chatId: string, endedSince: string, keptId: string | null = null): T3Agent[] | null {
    return this.#use((database) => agentsBelow(database, chatId, endedSince, keptId))
  }

  #read<T>(query: string, ...values: SQLInputValue[] | [Record<string, SQLInputValue>]): T[] | null {
    return this.#use((database) => database.prepare(query).all(...(values as SQLInputValue[])) as T[])
  }

  #use<T>(read: (database: DatabaseSync) => T): T | null {
    let database: DatabaseSync | undefined
    try {
      database = new DatabaseSync(this.#file, { readOnly: true })
      database.exec('PRAGMA busy_timeout=250')
      return read(database)
    } catch (error) {
      if (error instanceof SchemaError) throw error
      this.#logOnce(messageOf(error))
      return null
    } finally {
      database?.close()
    }
  }

  #logOnce(error: string): void {
    if (Date.now() - this.#lastLogAt < LOG_INTERVAL_MS) return
    this.#lastLogAt = Date.now()
    this.#log('warn', 't3-db.unavailable', { error })
  }
}

/** T3 Code continues a turn itself after a restart and after a usage limit. */
function continues(threadId: string, next: RunRow, run: RunRow): boolean {
  return next.continued === run.id || next.message_id?.startsWith(`limit-resume:${threadId}:${run.id}:`) === true
}

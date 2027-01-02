import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { messageOf } from './errors.ts'
import type { Log } from './log.ts'
import {
  ACTIVE_STATUSES,
  AGENT_QUERIES,
  agentsBelow,
  contextOf,
  hasTasks,
  optionalTime,
  requireIndexes,
  SchemaError,
  toRun,
  type Row,
  type T3Agent,
} from './t3-agents.ts'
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

/** Whether a thread can work as an orchestrator chat. Gone is archived or deleted, and it comes before settled. */
export type ChatState = 'live' | 'settled' | 'gone'

const MAX_LEVELS = 50

/**
 * T3 Code settles most background agents itself, so settled does not count for them. The state is null if the payload
 * cannot be read. CROSS JOIN keeps the order, so that the threads come from their primary key.
 */
export const CHAT_STATES = `SELECT t.thread_id AS id, CASE
    WHEN t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL THEN 'gone'
    WHEN json_valid(t.payload_json) THEN CASE
      WHEN json_extract(t.payload_json, '$.settledOverride') IS 'settled'
        AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent' THEN 'settled'
      ELSE 'live' END
    END AS state
  FROM json_each(?) AS ids CROSS JOIN orchestration_v2_projection_threads AS t ON t.thread_id = ids.value`

export const DIALOG_QUERIES = {
  dialogs: `SELECT i.status, i.updated_at, i.payload_json, r.status AS run_status,
      CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '$.startedAt') END AS dialog_started_at
    FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id
    WHERE i.thread_id = ? AND i.type = 'user_input_request' AND dialog_started_at >= ?
    ORDER BY dialog_started_at, i.ordinal`,
}

interface Dialog {
  question: string
  isOpen: boolean
  endedAt: string | null
  answer: string[] | null
}

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A matching dialog counts for the wait even when its answer is missing or ambiguous. */
function readDialog(row: Row, subject: string): Dialog | null {
  const { status, updated_at, payload_json, dialog_started_at: started_at, run_status } = row
  if (typeof status !== 'string' || typeof updated_at !== 'string' || typeof payload_json !== 'string' ||
      typeof started_at !== 'string' || !Number.isFinite(Date.parse(started_at))) return null
  const payload: unknown = JSON.parse(payload_json)
  if (!isRecord(payload) || !Array.isArray(payload.questions)) return null
  const questions = payload.questions.filter(isRecord)
  const matches = questions.filter(({ question }) => {
    if (typeof question !== 'string') return false
    const text = question.trimStart()
    return text.toLowerCase().startsWith(subject.toLowerCase()) && !/^[\p{L}\p{N}-]/u.test(text.slice(subject.length))
  })
  const first = matches[0]
  if (!first || typeof first.question !== 'string') return null
  // T3 Code can leave a request in waiting after its run ended.
  const active = run_status === null || (typeof run_status === 'string' && ACTIVE_STATUSES.includes(run_status))
  const isOpen = active && !['completed', 'interrupted', 'failed', 'cancelled'].includes(status)
  const dialog: Dialog = { question: first.question, isOpen, endedAt: isOpen ? null : updated_at, answer: null }
  if (status !== 'completed' || matches.length !== 1 || !isRecord(payload.questionAnswer)) return dialog
  const { id } = first
  const { answers } = payload.questionAnswer
  if (typeof id !== 'string' || !id.trim() || questions.some((q) => q !== first && q.id === id) ||
      !isRecord(answers) || !Object.hasOwn(answers, id)) return dialog
  const value = answers[id]
  const options = Array.isArray(first.options) ? first.options.filter(isRecord) : []
  const answer: string[] = []
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0')) return dialog
    const choices = options.filter((option) => option.value === item)
    const text = choices.length === 1 ? choices[0]!.label : item
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) return dialog
    answer.push(text.trim())
  }
  if (answer.length > 0) dialog.answer = answer
  return dialog
}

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
  /** Only the runs that wait in the queue. */
  queuedRun: `SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ? AND status = 'queued' LIMIT 1`,
  /** A turn completed after this time. */
  completed: `SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
    WHERE thread_id = ? AND status = 'completed' AND completed_at > ?) AS found`,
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

const ACCOUNT_QUERIES = {
  threads: AGENT_QUERIES.threads,
  accounts: `SELECT DISTINCT provider_instance_id AS id
    FROM json_each(:threads) CROSS JOIN orchestration_v2_projection_runs ON thread_id = json_each.value
    WHERE provider_instance_id IS NOT NULL AND provider_instance_id <> ''
      AND (status IN (${ACTIVE_STATUSES.map((status) => `'${status}'`).join(', ')}) OR completed_at >= :since)
    ORDER BY provider_instance_id`,
}

export const PROVIDER_QUERIES = {
  current: `SELECT active_provider_thread_id AS id FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
  thread: AGENT_QUERIES.providerThread,
  lastTurn: AGENT_QUERIES.lastTurn,
}

export const DRIVER_QUERIES = {
  current: PROVIDER_QUERIES.current,
  driver: `SELECT driver FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ?`,
}

export const MESSAGE_QUERIES = {
  first: `SELECT json_extract(payload_json, '$.text') AS text FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND role = 'user' ORDER BY created_at, message_id LIMIT 1`,
  /** A command is the whole text of a message. */
  command: `SELECT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND created_at >= ? AND role = 'user'
      AND trim(json_extract(payload_json, '$.text')) = ?) AS found`,
}

export type RenewalCommand = '/clear' | '/compact'

/**
 * Tested with T3 Code Beta 0.1.17: as a message to the thread, each of them is a command. After /clear a text can follow.
 * With Codex only the exact text /compact is a command, and it keeps a summary.
 */
const RENEWAL_COMMANDS = new Map<string | null, RenewalCommand>([
  ['claudeAgent', '/clear'],
  ['codex', '/compact'],
])

/** What empties the context of a thread with this driver. Null if the board knows no such command. */
export function renewalCommand(driver: string | null): RenewalCommand | null {
  return RENEWAL_COMMANDS.get(driver) ?? null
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
  readonly #knownProblems = new Set<string>()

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

  /** As hasUserMessage, for a command that has no space for a reference. */
  hasCommand(threadId: string, text: string, since: string): boolean | null {
    return this.#useThreads((database) => {
      const { found } = database.prepare(MESSAGE_QUERIES.command).get(threadId, since, text) as { found: number }
      return found === 1
    }, MESSAGE_QUERIES)
  }

  /** The text with which the thread began. Null if it cannot be read. */
  firstTask(threadId: string): string | null {
    return this.#useThreads((database) => {
      const first = database.prepare(MESSAGE_QUERIES.first).get(threadId) as { text: unknown } | undefined
      return typeof first?.text === 'string' ? first.text : null
    }, MESSAGE_QUERIES)
  }

  /**
   * The kind of provider that runs the thread, for example codex. Null if T3 Code does not say it, undefined if it cannot
   * be read.
   */
  driverOf(threadId: string): string | null | undefined {
    const provider = this.#useThreads((database) => {
      const id = providerThreadOf(database, threadId)
      const row = id ? database.prepare(DRIVER_QUERIES.driver).get(id) : undefined
      return { driver: (row as { driver: string | null } | undefined)?.driver ?? null }
    }, DRIVER_QUERIES)
    return provider?.driver
  }

  /** Whether a turn of the thread completed after this time. Null if it cannot be read. */
  hasCompletedSince(threadId: string, since: string): boolean | null {
    return this.#useThreads((database) => {
      const { found } = database.prepare(THREAD_QUERIES.completed).get(threadId, since) as { found: number }
      return found === 1
    })
  }

  /** The only place that decides the state of a chat. A thread is not in the map if its state is not known. */
  chatStates(threadIds: string[]): Map<string, ChatState> | null {
    const rows = this.#read<{ id: string; state: ChatState | null }>(CHAT_STATES, JSON.stringify(threadIds))
    return rows && new Map(rows.flatMap(({ id, state }) => (state === null ? [] : [[id, state] as const])))
  }

  /** Null also if the thread is not in the database. */
  chatState(threadId: string): ChatState | null {
    return this.chatStates([threadId])?.get(threadId) ?? null
  }

  /** The dialogs with this subject, oldest first. */
  dialogsAbout(threadId: string, subject: string, since: string): Dialog[] | null {
    return this.#useThreads((database) => {
      const rows = database.prepare(DIALOG_QUERIES.dialogs).all(threadId, since)
      return rows.flatMap((row) => readDialog(row, subject) ?? [])
    }, DIALOG_QUERIES)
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

  /** Null if it cannot be read or has a value that the board does not know, or if the thread is not in the database. */
  lastTurn(threadId: string): LastTurn | null {
    return this.#useThreads((database) => {
      // One view of the data for all queries, because T3 Code writes at the same time.
      database.exec('BEGIN')
      const get = (query: string, ...values: SQLInputValue[] | [Record<string, SQLInputValue>]) =>
        database.prepare(query).get(...(values as SQLInputValue[])) as Row | undefined
      const gone = get(THREAD_QUERIES.gone, threadId)
      if (!gone) return null
      const lastRun = toRun(get(THREAD_QUERIES.lastRun, threadId))
      const run = toRun(get(THREAD_QUERIES.activeRun, threadId)) ?? lastRun
      const end = run && get(THREAD_QUERIES.end, { thread: threadId, run: run.id })!
      return {
        goneAt: optionalTime(gone, 'at'),
        run: run && { id: run.id, status: run.status, endedAt: run.completedAt },
        isStopped: end?.stopped === 1,
        resetAt: end && optionalTime(end, 'reset_at'),
        lastActivityAt: optionalTime(get(THREAD_QUERIES.activity, threadId)!, 'at'),
      }
    })
  }

  /**
   * The threads between a thread and the chat above it, nearest first. 'outside' if the thread is not an agent below
   * the chat. Null if it cannot be read.
   */
  threadsAbove(threadId: string, chatId: string): string[] | 'outside' | null {
    const rows = this.#useThreads(
      (database) => database.prepare(THREAD_QUERIES.above).all({ thread: threadId, chat: chatId }) as { id: string }[],
    )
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

  /** Include archived agents, but stop at a fork or the chat of another area. */
  accountsUsed(chatId: string, since: string, otherChats: string[]): string[] | null {
    return this.#useThreads((database) => {
      database.exec('BEGIN')
      const rows = database.prepare(ACCOUNT_QUERIES.threads).all({ chat: chatId })
      const excluded = new Set(otherChats)
      const children = new Map<string, string[]>()
      for (const { id, parent, relationship } of rows) {
        if (relationship !== 'subagent' || typeof id !== 'string' || typeof parent !== 'string' || excluded.has(id)) continue
        const list = children.get(parent) ?? []
        list.push(id)
        children.set(parent, list)
      }
      const threads = new Set([chatId])
      for (const thread of threads) {
        for (const child of children.get(thread) ?? []) threads.add(child)
      }
      const accounts = database.prepare(ACCOUNT_QUERIES.accounts).all({ threads: JSON.stringify([...threads]), since })
      return accounts.flatMap(({ id }) => typeof id === 'string' ? [id] : [])
    }, ACCOUNT_QUERIES)
  }

  /** The context after the last turn of the provider. Null if it is not known. */
  contextOfThread(threadId: string): T3Agent['context'] {
    return this.#useThreads((database) => {
      const id = providerThreadOf(database, threadId)
      const turn = !id ? undefined : database.prepare(PROVIDER_QUERIES.lastTurn).get(id)
      return turn ? contextOf(turn as Row) : null
    }, PROVIDER_QUERIES)
  }

  /** What still keeps a thread itself from its end, without the agents below it. Null if it cannot be read or is not there. */
  openWorkOf(threadId: string): { hasBackgroundTask: boolean; hasQueuedRun: boolean } | null {
    return this.#useThreads(
      (database) => {
        const id = providerThreadOf(database, threadId)
        if (id === undefined) return null
        const provider = id === null ? undefined : database.prepare(PROVIDER_QUERIES.thread).get(id)
        return {
          hasBackgroundTask: provider !== undefined && hasTasks(provider as Row),
          hasQueuedRun: database.prepare(THREAD_QUERIES.queuedRun).get(threadId) !== undefined,
        }
      },
      { ...PROVIDER_QUERIES, queuedRun: THREAD_QUERIES.queuedRun },
    )
  }

  #read<T>(query: string, ...values: SQLInputValue[] | [Record<string, SQLInputValue>]): T[] | null {
    return this.#use((database) => database.prepare(query).all(...(values as SQLInputValue[])) as T[])
  }

  /** For the queries about one thread. Null also if T3 Code changed its database, for example without an index. */
  #useThreads<T>(read: (database: DatabaseSync) => T, queries: Record<string, string> = THREAD_QUERIES): T | null {
    try {
      return this.#use((database) => {
        requireIndexes(database, queries)
        return read(database)
      })
    } catch (error) {
      if (!(error instanceof SchemaError)) throw error
      if (!this.#knownProblems.has(error.message)) this.#log('warn', 't3-db.changed', { error: error.message })
      this.#knownProblems.add(error.message)
      return null
    }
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

/** Undefined if the thread is not in the database, null if it has no provider yet. */
function providerThreadOf(database: DatabaseSync, threadId: string): string | null | undefined {
  return (database.prepare(PROVIDER_QUERIES.current).get(threadId) as { id: string | null } | undefined)?.id
}

/** T3 Code continues a turn itself after a restart and after a usage limit. */
function continues(threadId: string, next: RunRow, run: RunRow): boolean {
  return next.continued === run.id || next.message_id?.startsWith(`limit-resume:${threadId}:${run.id}:`) === true
}

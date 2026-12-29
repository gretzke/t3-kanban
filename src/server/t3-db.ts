import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { messageOf } from './errors.ts'
import type { Log } from './log.ts'

const LOG_INTERVAL_MS = 3_600_000

export interface T3Project {
  project_id: string
  title: string
  workspace_root: string
  project_icon_json: string | null
  default_model_selection_json: string | null
  archived_at: string | null
  deleted_at: string | null
}

export interface LatestRun {
  runId: string | null
  status: string | null
  /** The thread has an open T3 request. */
  pending: boolean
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
      `SELECT project_id, title, workspace_root, project_icon_json, default_model_selection_json,
         archived_at, deleted_at
       FROM projection_projects`,
    )
  }

  latestRuns(threadIds: string[]): Map<string, LatestRun> | null {
    const rows = this.#read<{ thread_id: string; run_id: string | null; status: string | null; pending: number }>(
      `SELECT ids.value AS thread_id, run.run_id, run.status,
         EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests request
           WHERE request.thread_id = ids.value AND request.status = 'pending') AS pending
       FROM json_each(?) ids
       LEFT JOIN orchestration_v2_projection_runs run ON run.thread_id = ids.value
         AND run.ordinal = (SELECT MAX(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id = ids.value)`,
      JSON.stringify(threadIds),
    )
    if (!rows) return null
    return new Map(
      rows.map((row) => [row.thread_id, { runId: row.run_id, status: row.status, pending: row.pending === 1 }]),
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

  #read<T>(query: string, ...values: SQLInputValue[]): T[] | null {
    let database: DatabaseSync | undefined
    try {
      database = new DatabaseSync(this.#file, { readOnly: true })
      database.exec('PRAGMA busy_timeout=250')
      return database.prepare(query).all(...values) as T[]
    } catch (error) {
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

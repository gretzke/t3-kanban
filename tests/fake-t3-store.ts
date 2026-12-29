import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

/** State of the fake T3 Code: its threads, and the tables that the board reads from the T3 database. */

export interface FakeProject {
  id: string
  title: string
  root: string
  defaultModel?: object
  icon?: object
  archived?: boolean
}

export interface FakeThread {
  thread_id: string
  project_id: string
  title: string
  status: string
  runs: number
  pending: number
  created_at: string
  updated_at: string
  error: string | null
}

export interface FakeMessage {
  thread_id: string
  text: string
}

/** How the next calls of one t3 command behave. */
export interface Behavior {
  /** Wait before the thread or the message exists. */
  beforeMs?: number
  /** Wait between the effect and the end of the process. */
  afterMs?: number
  /** Ends with an error before or after the effect. */
  fail?: 'before' | 'after'
  /** Projects whose calls never end, to show a start that takes long. */
  holdProjects?: string[]
}

export type Behaviors = Partial<Record<'start' | 'send' | 'show' | 'list', Behavior>>

const ACTIVE = ['queued', 'preparing', 'starting', 'running']

export class FakeT3 {
  readonly folder: string
  readonly t3Database: string

  constructor(folder: string) {
    this.folder = folder
    this.t3Database = join(folder, 't3.sqlite')
  }

  create(projects: FakeProject[]): void {
    this.#withStore((store) =>
      store.exec(`
        CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT, runs INTEGER,
          pending INTEGER, created_at TEXT, updated_at TEXT, error TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id TEXT, text TEXT);
        CREATE TABLE calls (id INTEGER PRIMARY KEY, args TEXT);
      `),
    )
    const t3 = new DatabaseSync(this.t3Database)
    t3.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
        project_icon_json TEXT, default_model_selection_json TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL, status TEXT NOT NULL);
      CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        role TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    `)
    t3.close()
    this.setProjects(projects)
    this.behave({})
  }

  setProjects(projects: FakeProject[]): void {
    this.#withT3((t3) => {
      t3.exec('DELETE FROM projection_projects')
      for (const project of projects) {
        t3.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
          project.id,
          project.title,
          project.root,
          project.icon ? JSON.stringify(project.icon) : null,
          project.defaultModel ? JSON.stringify(project.defaultModel) : null,
          project.archived ? new Date().toISOString() : null,
        )
      }
    })
  }

  behave(behaviors: Behaviors): void {
    writeFileSync(join(this.folder, 'behavior.json'), JSON.stringify(behaviors))
  }

  behavior(command: string): Behavior {
    const behaviors = JSON.parse(readFileSync(join(this.folder, 'behavior.json'), 'utf8')) as Record<string, Behavior>
    return behaviors[command] ?? {}
  }

  recordCall(args: string[]): void {
    this.#withStore((store) => store.prepare('INSERT INTO calls (args) VALUES (?)').run(JSON.stringify(args)))
  }

  calls(command: string): string[][] {
    return this.#rows<{ args: string }>('SELECT args FROM calls ORDER BY id')
      .map((row) => JSON.parse(row.args) as string[])
      .filter((args) => args[1] === command)
  }

  addThread(thread: { id: string; projectId: string; title: string; status?: string }): void {
    const time = new Date().toISOString()
    this.#withStore((store) =>
      store
        .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, 0, ?, ?, NULL)')
        .run(thread.id, thread.projectId, thread.title, 'idle', time, time),
    )
    this.#newRun(thread.id, thread.status ?? 'running')
  }

  /** A busy thread gets the message as its next turn. */
  addMessage(threadId: string, text: string): void {
    this.#withStore((store) =>
      store.prepare('INSERT INTO messages (thread_id, text) VALUES (?, ?)').run(threadId, text),
    )
    this.#withT3((t3) =>
      t3
        .prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', ?, ?)")
        .run(crypto.randomUUID(), threadId, new Date().toISOString(), JSON.stringify({ createdBy: 'agent', text })),
    )
    if (!ACTIVE.includes(this.thread(threadId)!.status)) this.#newRun(threadId, 'running')
  }

  #newRun(threadId: string, status: string): void {
    this.#withStore((store) => store.prepare('UPDATE threads SET runs = runs + 1 WHERE thread_id = ?').run(threadId))
    const ordinal = this.thread(threadId)!.runs
    this.#withT3((t3) =>
      t3
        .prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)')
        .run(`run:${threadId}:${ordinal}`, threadId, ordinal, status),
    )
    this.setStatus(threadId, status)
  }

  /** Sets the status of the thread, and of its newest run unless runStatus is given. */
  setStatus(threadId: string, status: string, options: { runStatus?: string; error?: string } = {}): void {
    this.#withStore((store) =>
      store
        .prepare('UPDATE threads SET status = ?, error = ?, updated_at = ? WHERE thread_id = ?')
        .run(status, options.error ?? null, new Date().toISOString(), threadId),
    )
    this.#withT3((t3) =>
      t3
        .prepare('UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?')
        .run(options.runStatus ?? status, `run:${threadId}:${this.thread(threadId)!.runs}`),
    )
  }

  setPending(threadId: string, pending: boolean): void {
    this.#withStore((store) =>
      store.prepare('UPDATE threads SET pending = ? WHERE thread_id = ?').run(pending ? 1 : 0, threadId),
    )
    this.#withT3((t3) => {
      t3.prepare('DELETE FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ?').run(threadId)
      if (!pending) return
      t3.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, 'pending')").run(
        crypto.randomUUID(),
        threadId,
      )
    })
  }

  thread(threadId: string): FakeThread | undefined {
    return this.#rows<FakeThread>('SELECT * FROM threads WHERE thread_id = ?', threadId)[0]
  }

  threads(projectId?: string): FakeThread[] {
    return this.#rows<FakeThread>(
      'SELECT * FROM threads WHERE project_id = COALESCE(?, project_id) ORDER BY created_at DESC',
      projectId ?? null,
    )
  }

  messages(threadId: string): string[] {
    return this.#rows<FakeMessage>('SELECT * FROM messages WHERE thread_id = ? ORDER BY id', threadId).map(
      (message) => message.text,
    )
  }

  #rows<T>(query: string, ...values: SQLInputValue[]): T[] {
    let rows: T[] = []
    this.#withStore((store) => (rows = store.prepare(query).all(...values) as T[]))
    return rows
  }

  #withStore(use: (store: DatabaseSync) => void): void {
    withDatabase(join(this.folder, 'fake.sqlite'), use)
  }

  /** Tests move the T3 database away to make it unavailable. */
  #withT3(use: (t3: DatabaseSync) => void): void {
    if (existsSync(this.t3Database)) withDatabase(this.t3Database, use)
  }
}

function withDatabase(file: string, use: (database: DatabaseSync) => void): void {
  const database = new DatabaseSync(file)
  database.exec('PRAGMA busy_timeout=5000')
  try {
    use(database)
  } finally {
    database.close()
  }
}

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

/** State of the fake T3 Code: its threads, and the tables that the board reads from the T3 database. */

export interface FakeProject {
  id: string
  title: string
  root: string
  icon?: object
  archived?: boolean
}

export interface FakeThread {
  thread_id: string
  project_id: string
  title: string
  status: string
  pending: number
  delegated: number
  updated_at: string
}

export interface NewFakeThread {
  id: string
  projectId: string
  title: string
  status?: string
  /** Another thread started it as its subagent. */
  delegated?: boolean
  updatedAt?: string
}

export interface FakeMessage {
  thread_id: string
  text: string
}

/** How the next calls of one t3 command behave. */
export interface Behavior {
  /** Wait before the message is read. */
  readMs?: number
  /** Wait before the effect. */
  beforeMs?: number
  /** Wait between the effect and the end of the process. */
  afterMs?: number
  /** Ends with an error before or after the effect. */
  fail?: 'before' | 'after'
  /** As a T3 version that does not say whether a thread is a delegated one. */
  hidesRelationship?: boolean
}

export type Behaviors = Partial<Record<'send' | 'show' | 'list', Behavior>>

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
        CREATE TABLE threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT,
          pending INTEGER NOT NULL DEFAULT 0, delegated INTEGER NOT NULL, updated_at TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id TEXT, text TEXT);
        CREATE TABLE calls (id INTEGER PRIMARY KEY, args TEXT);
      `),
    )
    const t3 = new DatabaseSync(this.t3Database)
    t3.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL,
        project_icon_json TEXT, archived_at TEXT, deleted_at TEXT);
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
        t3.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?, ?, NULL)').run(
          project.id,
          project.title,
          project.root,
          project.icon ? JSON.stringify(project.icon) : null,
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

  addThread(thread: NewFakeThread): void {
    this.#withStore((store) =>
      store
        .prepare('INSERT INTO threads (thread_id, project_id, title, status, delegated, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(
          thread.id,
          thread.projectId,
          thread.title,
          thread.status ?? 'idle',
          thread.delegated ? 1 : 0,
          thread.updatedAt ?? new Date().toISOString(),
        ),
    )
  }

  removeThread(threadId: string): void {
    this.#withStore((store) => store.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId))
  }

  addMessage(threadId: string, text: string): void {
    this.#withStore((store) =>
      store.prepare('INSERT INTO messages (thread_id, text) VALUES (?, ?)').run(threadId, text),
    )
    this.#withT3((t3) =>
      t3
        .prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', ?, ?)")
        .run(crypto.randomUUID(), threadId, new Date().toISOString(), JSON.stringify({ createdBy: 'agent', text })),
    )
  }

  /** Opens or closes a request of T3 Code that waits for the user. */
  setPending(threadId: string, pending: boolean): void {
    this.#withStore((store) =>
      store.prepare('UPDATE threads SET pending = ? WHERE thread_id = ?').run(pending ? 1 : 0, threadId),
    )
  }

  thread(threadId: string): FakeThread | undefined {
    return this.#rows<FakeThread>('SELECT * FROM threads WHERE thread_id = ?', threadId)[0]
  }

  /** Without delegated threads, as the real command. Oldest first, because the board must not trust the order. */
  threads(projectId: string): FakeThread[] {
    return this.#rows<FakeThread>(
      'SELECT * FROM threads WHERE project_id = ? AND delegated = 0 ORDER BY updated_at',
      projectId,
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

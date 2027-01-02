import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { FakeAgents, type NewFakeAgent } from './fake-agents.ts'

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
  /** A thread that is not in the T3 database. */
  unknown?: boolean
}

/** The turn that a message gets. */
export interface FakeTurn {
  status: string
  endedAt?: string | null
  /** False if it ended in the queue. */
  started?: boolean
  /** The user stopped it. */
  stopped?: boolean
  /** It failed at a usage limit that ends then. */
  resetAt?: string
  /** T3 Code plans to continue it after the limit. */
  willResume?: boolean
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
  /** Wait before the effect until a later behavior does not have this. */
  isHeld?: boolean
  /** Keep the command alive after its effect until this flag is cleared. */
  isHeldAfter?: boolean
  /** Wait between the effect and the end of the process. */
  afterMs?: number
  /** Ends with an error before or after the effect. */
  fail?: 'before' | 'after'
  /** As a T3 version that does not say whether a thread is a delegated one. */
  hidesRelationship?: boolean
  /** The answer of a start has no thread id. */
  hidesThreadId?: boolean
}

export type Behaviors = Partial<Record<'send' | 'show' | 'list' | 'start', Behavior>> & { turn?: FakeTurn }

export class FakeT3 {
  readonly folder: string
  readonly t3Database: string
  readonly agents: FakeAgents

  constructor(folder: string) {
    this.folder = folder
    this.t3Database = join(folder, 't3.sqlite')
    this.agents = new FakeAgents((use) => this.#withT3(use))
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
        run_id TEXT, role TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
      CREATE INDEX orchestration_v2_projection_messages_thread_created_idx
        ON orchestration_v2_projection_messages(thread_id, created_at, message_id);
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL,
        title TEXT NOT NULL, active_provider_thread_id TEXT);
      CREATE INDEX orchestration_v2_projection_threads_project_updated_idx
        ON orchestration_v2_projection_threads(project_id, updated_at);
      CREATE INDEX orchestration_v2_projection_threads_root_thread_idx ON orchestration_v2_projection_threads(
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL, status TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL,
        requested_at TEXT NOT NULL, provider_instance_id TEXT);
      CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx
        ON orchestration_v2_projection_runs(thread_id, ordinal);
      CREATE INDEX orchestration_v2_projection_runs_thread_status_idx
        ON orchestration_v2_projection_runs(thread_id, status);
      CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        run_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL);
      CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
        ON orchestration_v2_projection_turn_items(thread_id, run_id);
      CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx
        ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);
      CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
        ON orchestration_v2_projection_turn_items(thread_id, type, status);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT,
        updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT);
      CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY,
        provider_thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, payload_json TEXT NOT NULL);
      CREATE UNIQUE INDEX orchestration_v2_projection_provider_turns_thread_ordinal_idx
        ON orchestration_v2_projection_provider_turns(provider_thread_id, ordinal);
      CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx
        ON orchestration_v2_projection_runtime_requests(thread_id, status);
      CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_kind TEXT NOT NULL,
        stream_id TEXT NOT NULL, stream_version INTEGER NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL,
        payload_json TEXT NOT NULL);
      CREATE UNIQUE INDEX idx_orch_events_stream_version
        ON orchestration_events(aggregate_kind, stream_id, stream_version);
      CREATE INDEX idx_orch_events_stream_sequence ON orchestration_events(aggregate_kind, stream_id, sequence);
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
    const path = join(this.folder, 'behavior.json')
    // A held command reads the file again and again, so it must never see a part of it.
    writeFileSync(`${path}.new`, JSON.stringify(behaviors))
    renameSync(`${path}.new`, path)
  }

  get behaviors(): Behaviors {
    return JSON.parse(readFileSync(join(this.folder, 'behavior.json'), 'utf8')) as Behaviors
  }

  behavior(command: string): Behavior {
    return (this.behaviors as Record<string, Behavior>)[command] ?? {}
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
    this.#listThread(thread)
    if (!thread.unknown) this.#withT3((t3) => writeThread(t3, thread))
  }

  /** An agent that can also get messages. */
  addAgentThread({ projectId, ...agent }: NewFakeAgent & { projectId: string }): void {
    this.addThread({ id: agent.id, projectId, title: agent.title ?? agent.id, delegated: true, unknown: true })
    this.agents.add(agent)
  }

  /** Without it the start command fails, and the harness fails the test. */
  allowStart(): void {
    writeFileSync(join(this.folder, 'can-start'), '')
  }

  get canStart(): boolean {
    return existsSync(join(this.folder, 'can-start'))
  }

  /** What `t3 thread start` does. */
  startThread(projectId: string, title: string, text: string): string {
    const id = `started-${crypto.randomUUID()}`
    this.#listThread({ id, projectId, title })
    // One transaction, because a test that sees the thread in the T3 database can hide the database at once.
    this.#withT3((t3) => {
      t3.exec('BEGIN IMMEDIATE')
      writeThread(t3, { id, projectId, title })
      writeMessage(t3, id, text, this.#turn())
      t3.exec('COMMIT')
    })
    this.#listMessage(id, text)
    return id
  }

  /** All threads of the T3 database that a start made, oldest first. */
  startedThreads(projectId: string): string[] {
    let ids: string[] = []
    this.#withT3((t3) => {
      const rows = t3
        .prepare(
          `SELECT thread_id AS id FROM orchestration_v2_projection_threads
           WHERE project_id = ? AND thread_id GLOB 'started-*' ORDER BY created_at`,
        )
        .all(projectId) as { id: string }[]
      ids = rows.map(({ id }) => id)
    })
    return ids
  }

  endThread(threadId: string, column: 'archived_at' | 'deleted_at', isEnded = true): void {
    this.#withT3((t3) =>
      t3
        .prepare(`UPDATE orchestration_v2_projection_threads SET ${column} = ? WHERE thread_id = ?`)
        .run(isEnded ? new Date().toISOString() : null, threadId),
    )
  }

  /** The user settles the thread, or T3 Code does it after some idle days. Or the user reopens it. */
  settle(threadId: string, isSettled = true): void {
    this.#withT3((t3) => writeSettled(t3, threadId, isSettled))
  }

  /** Changes the last turn of the thread. */
  setTurn(threadId: string, turn: FakeTurn): void {
    this.#withT3((t3) => {
      const { id } = t3
        .prepare('SELECT run_id AS id FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC')
        .get(threadId) as { id: string }
      writeTurn(t3, threadId, id, turn)
    })
  }

  /** A turn without a message of the board, for example one of the user or one with which T3 Code continues the last one. */
  addTurn(threadId: string, turn: FakeTurn, continues?: 'restart' | 'limit'): void {
    this.#withT3((t3) => {
      const last = t3
        .prepare('SELECT run_id AS id FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC')
        .get(threadId) as { id: string } | undefined
      const id = addRun(t3, threadId, {
        ...(continues === 'restart' ? { restartContinuationOfRunId: last!.id } : {}),
        userMessageId: continues === 'limit' ? `limit-resume:${threadId}:${last!.id}:${crypto.randomUUID()}` : crypto.randomUUID(),
      })
      writeTurn(t3, threadId, id, turn)
    })
  }

  /** T3 Code forgets the turns of a thread. */
  removeTurns(threadId: string): void {
    this.#withT3((t3) => {
      t3.prepare('DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ?').run(threadId)
      t3.prepare('DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ?').run(threadId)
    })
  }

  removeThread(threadId: string): void {
    this.#withStore((store) => store.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId))
  }

  /** A new message reopens a settled thread. */
  addMessage(threadId: string, text: string): void {
    this.#withT3((t3) => {
      writeSettled(t3, threadId, false)
      writeMessage(t3, threadId, text, this.#turn())
    })
    // Last, because a test that sees the message here can hide the T3 database at once.
    this.#listMessage(threadId, text)
  }

  addDialog(
    thread: string,
    dialog: { questions: unknown; status: string; startedAt?: string; endedAt?: string; answers?: unknown; run?: FakeTurn },
  ): void {
    const { questions, status, startedAt = new Date().toISOString(), endedAt, answers } = dialog
    this.#withT3((t3) => {
      const run = dialog.run ? addRun(t3, thread, {}) : null
      if (run && dialog.run) writeTurn(t3, thread, run, dialog.run)
      const payload = JSON.stringify({ questions, startedAt, questionAnswer: { answers } })
      t3.prepare(
        `INSERT INTO orchestration_v2_projection_turn_items
         SELECT ?, ?, ?, COALESCE(MAX(ordinal), 0) + 1, 'user_input_request', ?, ?, ?
         FROM orchestration_v2_projection_turn_items WHERE thread_id = ?`,
      ).run(crypto.randomUUID(), thread, run, status, endedAt ?? startedAt, payload, thread)
    })
    const ended = ['completed', 'interrupted', 'failed', 'cancelled']
    this.setPending(thread, !ended.includes(status) && !(dialog.run && ended.includes(dialog.run.status)))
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

  #turn(): FakeTurn {
    const turn = this.behavior('turn') as Partial<FakeTurn>
    return turn.status ? (turn as FakeTurn) : { status: 'running' }
  }

  #listThread(thread: NewFakeThread): void {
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

  #listMessage(threadId: string, text: string): void {
    this.#withStore((store) =>
      store.prepare('INSERT INTO messages (thread_id, text) VALUES (?, ?)').run(threadId, text),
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

function writeThread(t3: DatabaseSync, thread: NewFakeThread): void {
  const time = thread.updatedAt ?? new Date().toISOString()
  t3.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, NULL)').run(
    thread.id,
    thread.projectId,
    time,
    time,
    JSON.stringify({ lineage: { rootThreadId: thread.id } }),
    thread.title,
  )
}

function writeSettled(t3: DatabaseSync, threadId: string, isSettled: boolean): void {
  const payload = isSettled
    ? "json_set(payload_json, '$.settledOverride', 'settled', '$.settledAt', :time)"
    : "json_remove(payload_json, '$.settledOverride', '$.settledAt')"
  t3.prepare(
    `UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
     WHERE thread_id = :thread AND json_valid(payload_json)`,
  ).run({ thread: threadId, ...(isSettled ? { time: new Date().toISOString() } : {}) })
}

function writeMessage(t3: DatabaseSync, threadId: string, text: string, turn: FakeTurn): void {
  const id = crypto.randomUUID()
  const run = addRun(t3, threadId, { userMessageId: id })
  writeTurn(t3, threadId, run, turn)
  t3.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 'user', ?, ?)").run(
    id,
    threadId,
    run,
    new Date().toISOString(),
    JSON.stringify({ createdBy: 'agent', text }),
  )
}

function addRun(t3: DatabaseSync, threadId: string, payload: object): string {
  const { ordinal } = t3
    .prepare('SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM orchestration_v2_projection_runs WHERE thread_id = ?')
    .get(threadId) as { ordinal: number }
  const id = `run:thread:${threadId}:ordinal:${ordinal}`
  t3.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'queued', NULL, ?, ?, NULL)").run(
    id,
    threadId,
    ordinal,
    JSON.stringify(payload),
    new Date().toISOString(),
  )
  return id
}

function writeTurn(t3: DatabaseSync, threadId: string, runId: string, turn: FakeTurn): void {
  const isActive = ['queued', 'preparing', 'starting', 'running', 'waiting'].includes(turn.status)
  const endedAt = turn.endedAt ?? new Date().toISOString()
  const hasStarted = turn.started ?? turn.status !== 'queued'
  t3.prepare(
    `UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = ?,
       payload_json = json_set(payload_json, '$.startedAt', ?) WHERE run_id = ?`,
  ).run(turn.status, isActive ? null : endedAt, hasStarted ? endedAt : null, runId)
  const addItem = (type: string, status: string, payload: object) =>
    t3
      .prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 1, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), threadId, runId, type, status, endedAt, JSON.stringify(payload))
  if (turn.stopped) addItem('run_interrupt_request', 'completed', {})
  if (turn.status === 'failed') {
    addItem('error', 'failed', {
      failure: turn.resetAt ? { class: 'usage_limit', resetAt: turn.resetAt } : { class: 'transport_error', resetAt: null },
    })
  }
  const recovery = turn.willResume ? { runId, resetAt: turn.resetAt, autoResume: true } : null
  t3.prepare(
    `UPDATE orchestration_v2_projection_threads
     SET payload_json = json_set(payload_json, '$.limitRecovery', json(?)) WHERE thread_id = ?`,
  ).run(JSON.stringify(recovery), threadId)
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

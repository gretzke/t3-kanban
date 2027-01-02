import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

/** Agents in the T3 database of the fake: threads below a chat with their runs, items, turns and background tasks. */

export interface NewFakeAgent {
  id: string
  /** The chat or the agent that started it. */
  parent: string
  title?: string
  relationship?: string
  root?: string
}

export interface FakeRun {
  status: string
  requestedAt?: string
  startedAt?: string | null
  completedAt?: string | null
  account?: string
  model?: string
}

export interface FakeUsage {
  usedTokens?: number
  maxTokens?: number | null
  autoCompactThreshold?: number
  promptCacheExpiresAt?: string
}

const PREFIX = 'orchestration_v2_projection_'

export const minutesAgo = (minutes: number, from = Date.now()) => new Date(from - minutes * 60_000).toISOString()

export class FakeAgents {
  readonly #withT3: (use: (t3: DatabaseSync) => void) => void

  constructor(withT3: (use: (t3: DatabaseSync) => void) => void) {
    this.#withT3 = withT3
  }

  add({ id, parent, title = id, relationship = 'subagent', root }: NewFakeAgent): void {
    const above = this.#get<{ project: string; root: string }>(
      `SELECT project_id AS project, json_extract(payload_json, '$.lineage.rootThreadId') AS root
       FROM ${PREFIX}threads WHERE thread_id = ?`,
      parent,
    )
    const lineage = { parentThreadId: parent, relationshipToParent: relationship, rootThreadId: root ?? above!.root }
    const time = new Date().toISOString()
    this.run(
      `INSERT INTO ${PREFIX}threads VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
      id,
      above!.project,
      time,
      time,
      JSON.stringify({ lineage }),
      title,
    )
  }

  has(threadId: string): boolean {
    return this.#get(`SELECT 1 FROM ${PREFIX}threads WHERE thread_id = ?`, threadId) !== undefined
  }

  /** An agent with one run that started, and its last activity. */
  addRunning(agent: NewFakeAgent, activeAt: string): string {
    this.add(agent)
    const run = this.addRun(agent.id, { status: 'running', requestedAt: activeAt, startedAt: activeAt })
    this.addItem(agent.id, { at: activeAt })
    return run
  }

  addRun(threadId: string, run: FakeRun): string {
    const { ordinal } = this.#get<{ ordinal: number }>(
      `SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM ${PREFIX}runs WHERE thread_id = ?`,
      threadId,
    )!
    const id = `run:${threadId}:${ordinal}`
    const requestedAt = run.requestedAt ?? run.startedAt ?? new Date().toISOString()
    this.run(
      `INSERT INTO ${PREFIX}runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      threadId,
      ordinal,
      run.status,
      run.completedAt ?? null,
      JSON.stringify({ startedAt: run.startedAt ?? null, modelSelection: { model: run.model ?? 'demo-model' } }),
      requestedAt,
      run.account ?? null,
    )
    return id
  }

  /** The end of a run is an event with the list of its open background tasks, at exactly the same time. */
  endRun(runId: string, at: string, { status = 'completed', tasks }: { status?: string; tasks?: string[] } = {}): void {
    this.run(`UPDATE ${PREFIX}runs SET status = ?, completed_at = ? WHERE run_id = ?`, status, at, runId)
    if (tasks) this.setTasks(this.#threadOf(runId), tasks, at)
  }

  /** The item belongs to the last run of the thread, if there is one. */
  addItem(threadId: string, item: { type?: string; status?: string; at: string }): string {
    const run = this.#get<{ id: string }>(
      `SELECT run_id AS id FROM ${PREFIX}runs WHERE thread_id = ? ORDER BY ordinal DESC`,
      threadId,
    )
    const id = crypto.randomUUID()
    this.run(
      `INSERT INTO ${PREFIX}turn_items SELECT ?, ?, ?, COALESCE(MAX(ordinal), 0) + 1, ?, ?, ?, '{}'
       FROM ${PREFIX}turn_items WHERE thread_id = ?`,
      id,
      threadId,
      run?.id ?? null,
      item.type ?? 'assistant_message',
      item.status ?? 'completed',
      item.at,
      threadId,
    )
    return id
  }

  endItem(id: string, at: string): void {
    this.run(`UPDATE ${PREFIX}turn_items SET status = 'completed', updated_at = ? WHERE turn_item_id = ?`, at, id)
  }

  /** Changes the background tasks and writes the event about it. Undefined: the provider has no such list. */
  setTasks(threadId: string, tasks: unknown, at: string, providerThread = `provider-${threadId}`): void {
    const list = Array.isArray(tasks) ? tasks.map((taskId) => ({ taskId, kind: 'command' })) : tasks
    const payload = JSON.stringify({ id: providerThread, pendingBackgroundTasks: list })
    this.run(
      `INSERT INTO ${PREFIX}provider_threads VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json`,
      providerThread,
      threadId,
      at,
      payload,
    )
    if (providerThread === `provider-${threadId}`) this.#activate(threadId, providerThread)
    this.addEvent(threadId, 'provider-thread.updated', at, payload)
  }

  /** The kind of provider that runs the thread. Without it the board does not know it. */
  setDriver(threadId: string, driver: string): void {
    const providerThread = `provider-${threadId}`
    this.run(
      `INSERT INTO ${PREFIX}provider_threads VALUES (?, ?, ?, '{}', ?) ON CONFLICT DO UPDATE SET driver = excluded.driver`,
      providerThread,
      threadId,
      new Date().toISOString(),
      driver,
    )
    this.#activate(threadId, providerThread)
  }

  /** The message with which the thread began, a moment ago for the clock of the test. */
  setTask(threadId: string, text: string): void {
    this.run(
      `INSERT INTO ${PREFIX}messages VALUES (?, ?, NULL, 'user', ?, ?)`,
      crypto.randomUUID(),
      threadId,
      new Date().toISOString(),
      JSON.stringify({ createdBy: 'agent', text }),
    )
  }

  addEvent(threadId: string, type: string, at: string, payload = '{}'): void {
    this.run(
      `INSERT INTO orchestration_events (aggregate_kind, stream_id, stream_version, event_type, occurred_at, payload_json)
       SELECT 'thread', ?, COALESCE(MAX(stream_version), 0) + 1, ?, ?, ?
       FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?`,
      threadId,
      type,
      at,
      payload,
      threadId,
    )
  }

  addTurn(threadId: string, usage: FakeUsage | null): void {
    const providerThread = `provider-${threadId}`
    this.#activate(threadId, providerThread)
    this.run(
      `INSERT INTO ${PREFIX}provider_turns SELECT ?, ?, COALESCE(MAX(ordinal), 0) + 1, ?
       FROM ${PREFIX}provider_turns WHERE provider_thread_id = ?`,
      crypto.randomUUID(),
      providerThread,
      JSON.stringify(usage === null ? {} : { tokenUsage: usage }),
      providerThread,
    )
  }

  addRequest(threadId: string): string {
    const id = crypto.randomUUID()
    this.run(`INSERT INTO ${PREFIX}runtime_requests VALUES (?, ?, 'pending')`, id, threadId)
    return id
  }

  closeRequest(id: string): void {
    this.run(`UPDATE ${PREFIX}runtime_requests SET status = 'resolved' WHERE runtime_request_id = ?`, id)
  }

  setLimit(threadId: string, runId: string, resetAt: string): void {
    this.run(
      `UPDATE ${PREFIX}threads SET payload_json = json_set(payload_json, '$.limitRecovery', json(?)) WHERE thread_id = ?`,
      JSON.stringify({ runId, resetAt, autoResume: true }),
      threadId,
    )
  }

  /** One change of the T3 database, for a case without a helper. */
  run(query: string, ...values: SQLInputValue[]): void {
    this.#withT3((t3) => void t3.prepare(query).run(...values))
  }

  #get<T>(query: string, ...values: SQLInputValue[]): T | undefined {
    let row: T | undefined
    this.#withT3((t3) => (row = t3.prepare(query).get(...values) as T | undefined))
    return row
  }

  #threadOf(runId: string): string {
    return this.#get<{ id: string }>(`SELECT thread_id AS id FROM ${PREFIX}runs WHERE run_id = ?`, runId)!.id
  }

  #activate(threadId: string, providerThread: string): void {
    this.run(
      `UPDATE ${PREFIX}threads SET active_provider_thread_id = ? WHERE thread_id = ?`,
      providerThread,
      threadId,
    )
  }
}

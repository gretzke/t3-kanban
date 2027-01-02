import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HUMAN, type App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import type { LogFields } from '../src/server/log.ts'
import { listNotifications } from '../src/server/notifications.ts'
import { saveOrchestrator } from '../src/server/orchestrator.ts'
import { createOutboxWorker, refreshChats, type OutboxWorker } from '../src/server/outbox.ts'
import { refreshProjects } from '../src/server/projects.ts'
import { createSchedule, type Schedule } from '../src/server/schedule.ts'
import { newWatchState } from '../src/server/stalls.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { T3Db } from '../src/server/t3-db.ts'
import { claimTicket, createTicket, getTicket, type NewTicket } from '../src/server/tickets.ts'
import type { TicketDetail } from '../src/shared/types.ts'
import type { FakeT3 } from './fake-t3-store.ts'
import { CHAT, createFakeT3, DEMO, GARDEN, temporaryFolder } from './harness.ts'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE

/** The server without its listeners, with a given clock, a simulated connection and the fake t3 command. */
export class ScheduleApp {
  readonly app: App
  readonly t3: FakeT3
  readonly logs: { level: string; event: string; fields: LogFields }[] = []
  isOnline = true
  onlineChecks = 0
  schedule!: Schedule
  readonly #t: TestContext
  #outbox!: OutboxWorker
  #isClosed = false

  private constructor(t: TestContext, app: App, t3: FakeT3) {
    this.#t = t
    this.app = app
    this.t3 = t3
  }

  /** The clock is behind the real one, because the fake command uses the real one and nothing arrives before its send. */
  static async open(t: TestContext): Promise<ScheduleApp> {
    let opened: ScheduleApp | undefined
    const home = temporaryFolder(t, async () => {
      if (opened) opened.#close()
    })
    t.mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / MINUTE) * MINUTE - 240 * HOUR })
    const { t3, command } = createFakeT3(join(home, 'fake-t3'), [
      { id: DEMO, title: 'Demo', root: '/tmp/demo' },
      { id: GARDEN, title: 'Garden planner', root: '/tmp/garden' },
    ])
    mkdirSync(join(home, 'run'))
    const { config } = loadConfig(home)
    const app = {
      home,
      command: 'kanban',
      config: { ...config, t3Command: command, t3Caches: join(home, 'caches'), timing: { ...config.timing, settleMs: 100, quietMs: 1, quietMaxMs: 1 } },
      db: await openDatabase(home),
      t3db: new T3Db(t3.t3Database, () => {}),
      agentWatch: newWatchState(),
    } as unknown as App
    opened = new ScheduleApp(t, app, t3)
    const world = opened
    app.t3 = new T3Cli(app.config, join(home, 'run'))
    app.log = (level, event, fields = {}) => void world.logs.push({ level, event, fields })
    app.connection = {
      isOnline: async () => {
        world.onlineChecks++
        return world.isOnline
      },
    }
    refreshProjects(app)
    world.restart()
    return world
  }

  /** As a new server process. A message that waits would still have a timer of the old one. */
  restart(): void {
    if (this.#hasOpenMessage()) throw new Error('A message is still open')
    this.schedule?.stop()
    this.schedule = createSchedule(this.app)
    this.#outbox = createOutboxWorker(this.app)
    const outbox = this.#outbox
    this.app.db.onChange = () => void setImmediate(() => {
      if (outbox === this.#outbox && !this.#isClosed) outbox.pump()
    })
  }

  #hasOpenMessage(): boolean {
    return this.app.db.get("SELECT 1 FROM messages WHERE state IN ('pending', 'sending')") !== undefined
  }

  /** Without a waiting message the outbox has no timer, so the process of the test can end. */
  #close(): void {
    this.schedule.stop()
    this.app.db.onChange = () => {}
    this.app.db.run("UPDATE messages SET state = 'cancelled' WHERE state = 'pending'")
    this.#outbox.pump()
    this.#isClosed = true
    this.app.db.close()
    this.#t.mock.timers.reset()
    if (this.starts > 0 && !this.t3.canStart) throw new Error('The board called t3 thread start')
  }

  now(offset = 0): string {
    return new Date(Date.now() + offset).toISOString()
  }

  advance(ms: number): void {
    this.#t.mock.timers.setTime(Date.now() + ms)
  }

  /** Lets the time pass, runs one check and waits until the outbox has nothing to do at this time. */
  async run(ms = 0): Promise<void> {
    this.advance(ms)
    await this.schedule.check(new Date())
    await this.deliver()
  }

  async deliver(): Promise<void> {
    this.advance(5)
    // The server does this each 10 seconds.
    refreshChats(this.app)
    this.#outbox.pump()
    await until('an idle outbox', () => {
      const working = this.app.db.get(
        `SELECT 1 FROM messages m JOIN projects p ON p.id = m.project_id
           LEFT JOIN threads c ON c.thread_id = p.orchestrator_thread_id
           LEFT JOIN questions q ON q.number = m.question_number
           -- The dispatcher gets no loss, and in a hidden project no answer to the chat.
           LEFT JOIN dispatchers d ON d.thread_id = p.dispatcher_thread_id AND m.news IS NOT 'loss'
             AND NOT (p.hidden = 1 AND q.thread_id IS p.orchestrator_thread_id)
         WHERE m.state = 'sending' OR (m.state = 'pending' AND next_try_at <= ? AND orchestrator_thread_id IS NOT NULL
           AND (chat_state = 'live' OR (chat_state = 'gone' AND d.thread_id IS NOT NULL))
           AND (news IS NOT 'notes' OR from_dispatcher = 1 OR dispatcher_thread_id IS NOT NULL)
           AND (lost_reason IS NULL OR (news IN ('notes', 'clear', 'wake') AND lost_reason NOT IN ('gone', 'handed_over')))
           -- All others for the dispatcher wait for the first message that starts it.
           AND NOT EXISTS (SELECT 1 FROM messages w WHERE w.news IN ('clear', 'wake') AND w.state = 'pending'
             AND w.project_id = p.id AND w.id <> m.id AND m.news IS NOT 'loss' AND m.news IS NOT 'role'
             AND (m.news IS NULL OR m.news NOT IN ('clear', 'wake') OR w.id < m.id)
             AND (q.thread_id IS NULL OR q.thread_id IN (orchestrator_thread_id, dispatcher_thread_id))))`,
        this.now(),
      )
      return !working
    })
    // The worker frees the thread after the result is saved.
    await sleep(5)
  }

  /** One check each minute, as if the Mac is awake. */
  async runMinutes(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) await this.run(MINUTE)
  }

  registerChat(id = CHAT, projectId = DEMO): void {
    if (!this.t3.thread(id)) this.t3.addThread({ id, projectId, title: id })
    this.app.db.tx(() => saveOrchestrator(this.app, projectId, id))
  }

  chat(projectId = DEMO): string | null {
    const row = this.app.db.get<{ id: string | null }>(
      'SELECT orchestrator_thread_id AS id FROM projects WHERE id = ?',
      projectId,
    )
    return row!.id
  }

  create(title: string, fields: Partial<NewTicket> = {}): string {
    return createTicket(this.app, HUMAN, {
      clientId: null,
      projectId: DEMO,
      title,
      description: '',
      status: fields.startAt ? 'backlog' : 'todo',
      tags: [],
      mediaIds: [],
      claim: false,
      ...fields,
    }).key
  }

  /** A ticket that is due after one minute. */
  scheduled(title: string, fields: Partial<NewTicket> = {}): string {
    return this.create(title, { startAt: this.now(MINUTE), ...fields })
  }

  claim(key: string): void {
    claimTicket(this.app, { type: 'agent', threadId: 'worker' }, key, false)
  }

  ticket(key: string): TicketDetail {
    return getTicket(this.app, HUMAN, key)
  }

  notifications(): { ticketKey: string | null; body: string; isRead: boolean }[] {
    return listNotifications(this.app).map(({ ticketKey, body, readAt }) => ({ ticketKey, body, isRead: readAt !== null }))
  }

  /** The calls of the fake command, not the rows of the board. */
  get sends(): number {
    return this.t3.calls('send').length
  }

  get starts(): number {
    return this.t3.calls('start').length
  }

  /** The last turn of the chat ends now. */
  endTurn(status: string, fields: object = {}, chat = this.chat()!): void {
    this.t3.setTurn(chat, { status, endedAt: this.now(), ...fields })
  }
}

/** With the real clock, because the tests set the other one. */
export async function until(what: string, isTrue: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!isTrue()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${what}`)
    await sleep(10)
  }
}

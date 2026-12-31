import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { listNotifications } from '../src/server/notifications.ts'
import { createStandingRunner, type StandingRunner } from '../src/server/standing-runs.ts'
import { createStanding, getStanding, standingById, startStanding, type StandingRow } from '../src/server/standing.ts'
import type { StandingBody, StandingDetail } from '../src/shared/types.ts'
import { DEMO, killLeftCommands, NODE, REPO, temporaryFolder } from './harness.ts'
import { ScheduleApp, until } from './schedule-app.ts'

export const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }

interface WorkerCall {
  pid: number
  args: string[]
  env: Record<string, string>
  folder: string
  files: string[]
  input: string
  child?: number
}

export interface WorkerAnswer {
  result?: object
  raw?: string
  error?: string
  exit?: number
  delayMs?: number
  waitFor?: string
  isStubborn?: boolean
  child?: boolean
}

/** The fake worker and a check that prints what the test wrote. */
export class FakeWorker {
  readonly folder: string

  constructor(folder: string) {
    this.folder = folder
    mkdirSync(folder, { recursive: true })
    this.answer({})
  }

  get command(): string[] {
    return [process.execPath, NODE[1], join(REPO, 'tests/fake-worker.mjs'), this.folder, '{model}', '{tools}', '{settings}']
  }

  /** Prints the news once and counts its runs. */
  get script(): string {
    const { folder } = this
    return `echo >> '${folder}/checks'\nif [ -f '${folder}/news' ]; then cat '${folder}/news'; rm '${folder}/news'; fi\n`
  }

  answer(answer: WorkerAnswer): void {
    this.#write('answer.json', JSON.stringify(answer))
  }

  news(text: string): void {
    this.#write('news', text)
  }

  #write(name: string, text: string): void {
    writeFileSync(join(this.folder, 'new.tmp'), text)
    renameSync(join(this.folder, 'new.tmp'), join(this.folder, name))
  }

  get calls(): WorkerCall[] {
    const calls = []
    for (let number = 1; existsSync(join(this.folder, `call-${number}.json`)); number++) {
      calls.push(JSON.parse(readFileSync(join(this.folder, `call-${number}.json`), 'utf8')))
    }
    return calls
  }

  get checks(): number {
    const file = join(this.folder, 'checks')
    return existsSync(file) ? readFileSync(file, 'utf8').length : 0
  }
}

/** The data block of a prompt. */
export function dataOf({ input }: { input: string }): string {
  const marker = /Between the two lines with (\S+) is data/.exec(input)![1]
  return input.split(`\n${marker}\n`)[1]!
}

/** The server functions and the runner with a given clock and real commands. */
export class StandingApp {
  readonly world: ScheduleApp
  readonly app: App
  readonly worker: FakeWorker
  runner!: StandingRunner

  private constructor(world: ScheduleApp, worker: FakeWorker) {
    this.world = world
    this.app = world.app
    this.worker = worker
  }

  /** Without the runner nothing starts a command. */
  static async open(t: TestContext, hasRunner = true): Promise<StandingApp> {
    let opened: StandingApp | undefined
    // Before the folder and the database of the world disappear.
    const folder = temporaryFolder(t, async () => {
      await opened?.runner?.stop()
      killLeftCommands(folder)
      if (opened) killLeftCommands(opened.app.home)
    })
    const world = await ScheduleApp.open(t)
    opened = new StandingApp(world, new FakeWorker(join(folder, 'worker')))
    Object.assign(world.app.config, { workerCommand: opened.worker.command, workerEnv: { SHOP: 'acme' } })
    if (hasRunner) opened.restartRunner()
    return opened
  }

  restartRunner(): void {
    this.world.restart()
    const { db } = this.app
    const toOutbox = db.onChange
    const runner = createStandingRunner(this.app)
    this.runner = runner
    db.onChange = (event) => {
      toOutbox(event)
      setImmediate(() => runner.pump())
    }
  }

  create(fields: Partial<StandingBody> = {}): string {
    const check = { kind: 'script' as const, script: this.worker.script }
    return createStanding(this.app, AGENT, DEMO, { name: 'Watch the shop', instructions: 'Do it.', check, ...fields }).key
  }

  start(key: string): StandingDetail {
    return startStanding(this.app, HUMAN, key, this.task(key).version, true)
  }

  /** A task that the user started. Its first check ran. */
  async started(fields: Partial<StandingBody> = {}): Promise<string> {
    const key = this.create(fields)
    this.start(key)
    await this.idle()
    return key
  }

  task(key: string): StandingDetail {
    return getStanding(this.app, key)
  }

  row(key: string): StandingRow {
    return standingById(this.app, Number(key.slice(2)))
  }

  waiting(key: string): string[] {
    const rows = this.app.db.all<{ body: string }>(
      'SELECT body FROM standing_news WHERE standing_id = ? ORDER BY id',
      Number(key.slice(2)),
    )
    return rows.map(({ body }) => body)
  }

  outcomes(key: string): (string | null)[] {
    return this.task(key).runs.map(({ kind, outcome }) => (kind === 'check' ? `check ${outcome}` : outcome)).reverse()
  }

  /** The oldest first, without the one for the draft. */
  notes(): string[][] {
    const notes = listNotifications(this.app).map(({ kind, title, body }) => [kind, title, body])
    return notes.filter(([, , body]) => body !== 'Ready to start').reverse()
  }

  /** Lets the time pass, then one tick. */
  async pass(ms: number): Promise<void> {
    this.world.advance(ms)
    this.runner.tick(new Date())
    await this.idle()
  }

  /** No run, and none that starts directly after another one. */
  async idle(): Promise<void> {
    let quiet = 0
    await until('an idle runner', () => {
      const isRunning = this.app.db.get('SELECT 1 FROM standing_tasks WHERE run_ref IS NOT NULL') !== undefined
      quiet = isRunning ? 0 : quiet + 1
      return quiet > 5
    })
  }

  async called(count: number): Promise<WorkerCall> {
    await until(`${count} calls of the worker`, () => this.worker.calls.length >= count)
    return this.worker.calls[count - 1]!
  }

  /** The messages that the chat got. */
  async messages(chat: string): Promise<string[]> {
    await this.world.deliver()
    return this.world.t3.messages(chat)
  }
}

export function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

export async function gone(pid: number): Promise<void> {
  await until(`the end of ${pid}`, () => !isAlive(pid), 10_000)
}


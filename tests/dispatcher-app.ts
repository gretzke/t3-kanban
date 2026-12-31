import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createAgentWatch, type AgentWatch } from '../src/server/agents.ts'
import { HUMAN, type Actor } from '../src/server/app.ts'
import type { Timing } from '../src/server/config.ts'
import {
  dispatcherInfo,
  registerDispatcher,
  removeDispatcher,
  renewOrHandOver,
  repairDispatcher,
  repairOfDelivery,
  sendNote,
} from '../src/server/dispatcher.ts'
import { projectById } from '../src/server/projects.ts'
import { answerQuestion, askQuestion } from '../src/server/questions.ts'
import type { Delivery, DispatcherInfo, Project } from '../src/shared/types.ts'
import type { FakeT3 } from './fake-t3-store.ts'
import { Board, CHAT, DEMO, waitFor, type Response } from './harness.ts'
import { MINUTE, ScheduleApp } from './schedule-app.ts'

export const DISPATCHER = 'dispatcher'
/** The first message of a dispatcher whose provider the board knows. */
export const TASK = 'You are the dispatcher.\n\nRead docs/dispatcher.md first.'

/** What empties the context, for each driver. */
export const RENEW_COMMANDS = { claudeAgent: /^\/clear kb-[0-9a-f]{12}$/, codex: /^\/compact$/ }
/** The answer to the command of the dispatcher. */
export const RENEW_TEXT =
  'The board now empties your context and then sends you a message with all that you need to continue. End your turn with one short sentence. Do not end it with REPLACE, also if your instructions say so. If a report of an agent reaches you before that, write it into its ticket.'

/** No loss and no change of a dispatcher writes to the chat or to the user. */
export function assertQuietChat(world: ScheduleApp, chats: string[] = [CHAT]): void {
  for (const chat of chats) assert.deepEqual(world.t3.messages(chat), [], chat)
  assert.deepEqual(world.app.db.all("SELECT 1 FROM messages WHERE news = 'loss'"), [])
  assert.deepEqual(world.notifications().filter(({ isRead }) => !isRead), [])
}

/** A dispatcher that can get messages, and the buffer between it and the chat. */
export function addDispatcherThread(t3: FakeT3, id = DISPATCHER, chat = CHAT, projectId = DEMO): void {
  t3.agents.add({ id: `buffer-of-${id}`, parent: chat, title: 'Buffer' })
  t3.addAgentThread({ id, parent: `buffer-of-${id}`, projectId, title: 'Dispatcher' })
}

/* On a real server. */

export const registerRaw = (board: Board, thread: string | null, body: object = {}): Promise<Response> =>
  board.agentRaw(thread, 'POST', '/agent/dispatcher', body)

export const readDispatcher = (board: Board, thread: string | null = null): Promise<DispatcherInfo> =>
  board.agent(thread, 'GET', '/agent/dispatcher')

export const note = (board: Board, body: string, chat = CHAT): Promise<DispatcherInfo> =>
  board.agent(chat, 'POST', '/agent/dispatcher/messages', { body })

export const handOverRaw = (board: Board, thread: string | null = DISPATCHER): Promise<Response> =>
  board.agentRaw(thread, 'POST', '/agent/dispatcher/hand-over')

/** The user presses "Start again" next to the lost dispatcher. */
export const repair = (board: Board): Promise<Project> => board.web('POST', `/api/projects/${DEMO}/dispatcher/repair`, {})

export async function replaceDispatcher(board: Board, id: string, chat = CHAT): Promise<DispatcherInfo> {
  addDispatcherThread(board.t3, id, chat)
  return board.agent(id, 'POST', '/agent/dispatcher', { replace: true })
}

export async function dispatcherBoard(t: TestContext, timing: Partial<Timing> = {}): Promise<Board> {
  const board = await Board.create(t, { timing })
  await board.registerChat()
  // Each turn ends at once, so that no dispatcher looks busy.
  board.t3.behave({ turn: { status: 'completed' } })
  await replaceDispatcher(board, DISPATCHER)
  // The board asks T3 Code for the link after the registration. No later call is this one.
  await waitFor('the link', async () => (await readDispatcher(board)).project.dispatcher!.link)
  return board
}

/** The server without its listeners, with a given clock, the watch and a registered dispatcher. */
export class DispatcherApp {
  readonly world: ScheduleApp
  readonly #driver: string | null
  readonly #watch: AgentWatch

  private constructor(world: ScheduleApp, driver: string | null) {
    this.world = world
    this.#driver = driver
    this.#watch = createAgentWatch(world.app)
    this.#watch.check(new Date())
  }

  /** Without a driver the provider is one that the board does not know. */
  static async open(t: TestContext, driver: string | null = null): Promise<DispatcherApp> {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    const app = new DispatcherApp(world, driver)
    app.completeTurns()
    app.register()
    return app
  }

  get t3(): FakeT3 {
    return this.world.t3
  }

  get project(): Project {
    return dispatcherInfo(this.world.app, projectById(this.world.app, DEMO), null).project
  }

  get loss() {
    return this.project.dispatcher!.lost?.reason ?? null
  }

  register(id = DISPATCHER, replace = true): void {
    const { app } = this.world
    if (!this.t3.thread(id)) {
      addDispatcherThread(this.t3, id, this.world.chat()!)
      this.t3.agents.setTask(id, TASK)
      if (this.#driver !== null) this.t3.agents.setDriver(id, this.#driver)
    }
    registerDispatcher(app, agent(id), projectById(app, DEMO), replace)
  }

  remove(): void {
    removeDispatcher(this.world.app, agent(CHAT), projectById(this.world.app, DEMO))
  }

  note(body: string, from = CHAT): DispatcherInfo {
    return sendNote(this.world.app, agent(from), projectById(this.world.app, DEMO), body)
  }

  /** The text that the command prints. */
  handOver(id = DISPATCHER): string {
    return renewOrHandOver(this.world.app, agent(id), projectById(this.world.app, DEMO)).instructions
  }

  /** The user presses "Start again" next to the lost dispatcher. */
  repair(actor: Actor = HUMAN): void {
    repairDispatcher(this.world.app, actor, { projectId: DEMO, subProjectId: null })
  }

  /** The same next to a ticket that waits. */
  repairAt(key: string): Delivery {
    return repairOfDelivery(this.world.app, HUMAN, this.delivery(key).id)
  }

  /** From now on each turn of a message fails at once. */
  failTurns(offset = 0): void {
    this.t3.behave({ turn: { status: 'failed', endedAt: this.world.now(offset) } })
  }

  /** From now on each turn of a message completes. */
  completeTurns(): void {
    this.t3.behave({ turn: { status: 'completed' } })
    this.#endTurnsAfter(0)
  }

  /**
   * A completed turn ends a moment after the send for the given clock. Without this it ends in its future, and that
   * would be after each later wake too.
   */
  #endTurnsAfter(offset: number): void {
    const { turn, ...others } = this.t3.behaviors
    if (turn?.status === 'completed') this.t3.behave({ ...others, turn: { ...turn, endedAt: this.world.now(offset + 1000) } })
  }

  /** What the board sent to start a dispatcher, oldest first. */
  get wakes(): { news: string; body: string; state: string }[] {
    return this.world.app.db
      .all<{ news: string; body: string; state: string }>(
        "SELECT news, body, state FROM messages WHERE news IN ('clear', 'wake') ORDER BY id",
      )
      .map((row) => ({ ...row }))
  }

  /** One check of everything each minute, as if the Mac is awake. */
  async pass(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      this.#endTurnsAfter(MINUTE)
      this.world.advance(MINUTE)
      this.#watch.check(new Date())
      await this.world.schedule.check(new Date())
      await this.world.deliver()
    }
  }

  /** The same while each turn that the board causes fails. */
  async passFailing(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      this.failTurns(MINUTE)
      await this.pass(1)
    }
  }

  /** Its last turn failed, and both wakes of the board did not help. */
  async failForGood(): Promise<void> {
    this.addTurn('failed')
    await this.passFailing(30)
  }

  /** The first click of the user did not help either, so the next one asks the chat. */
  async failAfterRepair(): Promise<void> {
    await this.failForGood()
    this.repair()
    await this.passFailing(11)
  }

  /** A turn that the board did not cause. */
  addTurn(status: string, fields: object = {}, id = DISPATCHER): void {
    this.t3.addTurn(id, { status, endedAt: this.world.now(), ...fields })
  }

  /** The time of the archive is the one of the given clock. */
  archive(id = DISPATCHER, isArchived = true): void {
    this.t3.agents.run(
      'UPDATE orchestration_v2_projection_threads SET archived_at = ? WHERE thread_id = ?',
      isArchived ? this.world.now() : null,
      id,
    )
  }

  /** A question of the thread that the user answers now. */
  answeredQuestion(threadId: string, question: string, ticketKey: string | null = null): string {
    const { app } = this.world
    const fields = { question, options: ['Red', 'Blue'], context: '', recommended: null, ticketKey, blocking: false, mediaIds: [] }
    const { key } = askQuestion(app, agent(threadId), projectById(app, DEMO), fields)
    answerQuestion(app, { type: 'human' }, key, { option: 0 })
    return key
  }

  messages(id = DISPATCHER): string[] {
    return this.t3.messages(id)
  }

  /** How many wakes since the last turn that completed. */
  get wakeCount(): number {
    return this.world.app.db.get<{ wakes: number }>('SELECT wakes FROM dispatchers WHERE thread_id = ?', DISPATCHER)!.wakes
  }

  delivery(key: string): Delivery {
    return this.world.ticket(key).delivery!
  }
}

export const agent = (threadId: string): Actor => ({ type: 'agent', threadId })

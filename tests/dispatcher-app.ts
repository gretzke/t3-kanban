import type { TestContext } from 'node:test'
import { createAgentWatch, type AgentWatch } from '../src/server/agents.ts'
import type { Actor } from '../src/server/app.ts'
import type { Timing } from '../src/server/config.ts'
import { dispatcherInfo, handOver, registerDispatcher, removeDispatcher, sendNote } from '../src/server/dispatcher.ts'
import { projectById } from '../src/server/projects.ts'
import { answerQuestion, askQuestion } from '../src/server/questions.ts'
import type { Delivery, DispatcherInfo, Project } from '../src/shared/types.ts'
import type { FakeT3 } from './fake-t3-store.ts'
import { Board, CHAT, DEMO, waitFor, type Response } from './harness.ts'
import { MINUTE, ScheduleApp } from './schedule-app.ts'

export const DISPATCHER = 'dispatcher'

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
  readonly #watch: AgentWatch

  private constructor(world: ScheduleApp) {
    this.world = world
    this.#watch = createAgentWatch(world.app)
    this.#watch.check(new Date())
  }

  static async open(t: TestContext): Promise<DispatcherApp> {
    const world = await ScheduleApp.open(t)
    world.registerChat()
    world.t3.behave({ turn: { status: 'completed' } })
    const app = new DispatcherApp(world)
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
    if (!this.t3.thread(id)) addDispatcherThread(this.t3, id, this.world.chat()!)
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
    return handOver(this.world.app, agent(id), projectById(this.world.app, DEMO)).instructions
  }

  /** One check of everything each minute, as if the Mac is awake. */
  async pass(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      this.world.advance(MINUTE)
      this.#watch.check(new Date())
      await this.world.schedule.check(new Date())
      await this.world.deliver()
    }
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

  delivery(key: string): Delivery {
    return this.world.ticket(key).delivery!
  }
}

export const agent = (threadId: string): Actor => ({ type: 'agent', threadId })

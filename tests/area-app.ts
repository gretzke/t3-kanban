import { renameSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { createAgentWatch, type AgentWatch } from '../src/server/agents.ts'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket, restoreTicket } from '../src/server/archive.ts'
import { areaOf, type Area } from '../src/server/areas.ts'
import { registerDispatcher } from '../src/server/dispatcher.ts'
import { saveOrchestrator } from '../src/server/orchestrator.ts'
import { refreshChats, resolveDelivery, retryDelivery } from '../src/server/outbox.ts'
import { projectById } from '../src/server/projects.ts'
import { answerQuestion, askQuestion } from '../src/server/questions.ts'
import { areaByName, deleteSubProject, insertSubProject } from '../src/server/sub-projects.ts'
import { addComment, claimTicket, createTicket, editTicket, getTicket, moveTicket, type NewTicket } from '../src/server/tickets.ts'
import type { Delivery, DeliveryState, TicketDetail } from '../src/shared/types.ts'
import { addDispatcherThread } from './dispatcher-app.ts'
import type { FakeT3 } from './fake-t3-store.ts'
import { DEMO } from './harness.ts'
import { MINUTE, ScheduleApp, until } from './schedule-app.ts'

/** The main part is null. The chat of a part is main, web or api, and its dispatcher main-d, web-d or api-d. */
export type Part = 'Web' | 'Api' | null

export const chatOf = (part: Part): string => (part === null ? 'main' : part.toLowerCase())
export const agentIn = (thread: string): Actor => ({ type: 'agent', threadId: thread })

/** The server without its listeners, with a given clock and a project that has the sub-projects Web and Api. */
export class AreaApp {
  readonly world: ScheduleApp
  readonly #watch: AgentWatch
  #working = 0

  private constructor(world: ScheduleApp) {
    this.world = world
    this.#watch = createAgentWatch(world.app)
    this.#watch.check(new Date())
    const { t3 } = world.app
    const inOnePlace = t3.inOnePlace.bind(t3)
    t3.inOnePlace = async (work, options) => {
      this.#working++
      try {
        return await inOnePlace(work, options)
      } finally {
        this.#working--
      }
    }
  }

  /** Each named part has a live chat. */
  static async open(t: TestContext, chats: Part[] = [null, 'Web', 'Api']): Promise<AreaApp> {
    const world = await ScheduleApp.open(t)
    const app = new AreaApp(world)
    for (const name of ['Web', 'Api']) app.add(name)
    for (const part of chats) app.register(part)
    return app
  }

  get app(): App {
    return this.world.app
  }

  get t3(): FakeT3 {
    return this.world.t3
  }

  add(name: string): number {
    const input = { name, responsibility: `The ${name} part`, folders: [] }
    return this.app.db.tx(() => insertSubProject(this.app, projectById(this.app, DEMO), input).subProjectId!)
  }

  id(part: string | null): number | null {
    return part === null ? null : areaByName(this.app, DEMO, part)!.subProjectId
  }

  area(part: Part): Area {
    return areaOf(this.app, DEMO, this.id(part))
  }

  /** The user chose the chat. */
  register(part: Part, thread: string | null = chatOf(part)): void {
    if (thread !== null && !this.t3.thread(thread)) this.t3.addThread({ id: thread, projectId: DEMO, title: thread })
    refreshChats(this.app)
    this.app.db.tx(() => saveOrchestrator(this.app, DEMO, thread, this.id(part)))
  }

  addDispatcher(part: Part, id = `${chatOf(part)}-d`): void {
    addDispatcherThread(this.t3, id, chatOf(part))
    registerDispatcher(this.app, agentIn(id), projectById(this.app, DEMO), true)
  }

  delete(part: 'Web' | 'Api'): void {
    deleteSubProject(this.app, HUMAN, this.id(part)!)
  }

  /* Tickets. */

  create(part: Part, fields: Partial<NewTicket> = {}, actor: Actor = HUMAN): string {
    return createTicket(this.app, actor, {
      clientId: null,
      projectId: DEMO,
      ...(fields.parentKey ? {} : { subProjectId: this.id(part) }),
      title: 'Ticket',
      description: '',
      status: fields.startAt ? 'backlog' : 'todo',
      tags: [],
      mediaIds: [],
      claim: false,
      ...fields,
    }).key
  }

  give(key: string, part: Part, actor: Actor = HUMAN): void {
    editTicket(this.app, actor, key, { subProjectId: this.id(part) })
  }

  edit(key: string, changes: Parameters<typeof editTicket>[3], actor: Actor = HUMAN): void {
    editTicket(this.app, actor, key, changes)
  }

  move(key: string, status: 'todo' | 'backlog' | 'review' | 'done', actor: Actor = HUMAN): void {
    moveTicket(this.app, actor, key, { status })
  }

  claim(key: string, thread = 'worker'): void {
    claimTicket(this.app, agentIn(thread), key, false)
  }

  comment(key: string, body: string): void {
    addComment(this.app, HUMAN, key, { clientId: null, body, mediaIds: [] })
  }

  archive(key: string): void {
    archiveTicket(this.app, HUMAN, key)
  }

  restore(key: string, actor: Actor = HUMAN): void {
    restoreTicket(this.app, actor, key)
  }

  /** The thread asks a question, and the user answers it now. */
  answer(thread: string): void {
    const fields = { question: 'Which color?', options: ['Red', 'Blue'], context: '', recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
    const { key } = askQuestion(this.app, agentIn(thread), projectById(this.app, DEMO), fields)
    answerQuestion(this.app, HUMAN, key, { option: 0 })
  }

  ticket(key: string): TicketDetail {
    return getTicket(this.app, HUMAN, key)
  }

  delivery(key: string): Delivery | null {
    return this.ticket(key).delivery
  }

  /** All messages that were not cancelled, oldest first. */
  get messages(): { id: number; news: string | null; state: DeliveryState }[] {
    return this.app.db.all("SELECT id, news, state FROM messages WHERE state <> 'cancelled' ORDER BY id")
  }

  retry(id: number): void {
    retryDelivery(this.app, HUMAN, id)
  }

  /** The user saw the uncertain message in the thread. */
  resolve(id: number): void {
    resolveDelivery(this.app, HUMAN, id)
  }

  /* The state of T3 Code. */

  settle(thread: string, isSettled = true): void {
    this.t3.settle(thread, isSettled)
  }

  end(thread: string, isEnded = true): void {
    this.t3.endThread(thread, 'archived_at', isEnded)
  }

  /** A request of T3 Code in the thread waits for the user, so the messages to it wait without an attempt. */
  wait(thread: string, isWaiting = true): void {
    this.t3.setPending(thread, isWaiting)
    if (!isWaiting) this.world.advance(MINUTE)
  }

  /** The time until a message is tried again. */
  pass(minutes = 6): void {
    this.world.advance(minutes * MINUTE)
  }

  #wake(): void {
    refreshChats(this.app)
    this.app.db.tx(() => this.app.db.changed('projects'))
  }

  /** Waits until the outbox has nothing to do at this time. */
  async deliver(): Promise<void> {
    this.world.advance(5)
    this.#wake()
    let idleTurns = 0
    await until('an idle outbox', () => {
      const isSending = this.app.db.get("SELECT 1 FROM messages WHERE state = 'sending'") !== undefined
      idleTurns = isSending || this.#working > 0 ? 0 : idleTurns + 1
      return idleTurns > 3
    })
  }

  /** One check of the start times, then the outbox. */
  async run(ms = 0): Promise<void> {
    this.world.advance(ms)
    refreshChats(this.app)
    await this.world.schedule.check(new Date())
    await this.deliver()
  }

  /** One check of everything each minute, as if the Mac is awake. */
  async minutes(count: number): Promise<void> {
    for (let minute = 0; minute < count; minute++) {
      this.world.advance(MINUTE)
      this.#watch.check(new Date())
      await this.world.schedule.check(new Date())
      await this.deliver()
    }
  }

  /** The same while each turn that the board causes fails at once. */
  async minutesFailing(count: number): Promise<void> {
    for (let minute = 0; minute < count; minute++) {
      this.t3.behave({ turn: { status: 'failed', endedAt: this.world.now(MINUTE) } })
      await this.minutes(1)
    }
    this.t3.behave({})
  }

  /** The next send does not arrive, so its message waits for the next try. */
  async failSend(): Promise<void> {
    this.t3.behave({ send: { fail: 'before' } })
    await this.deliver()
    this.t3.behave({})
  }

  /** No try arrives. */
  async failAll(): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.failSend()
      this.pass()
    }
  }

  /** The send runs until the next call of finishSend. One that fails does not arrive. */
  startSend(fails = false): Promise<void> {
    return this.#start('send', fails ? { fail: 'before' } : {})
  }

  /** The worker looks at the thread before a send. It goes on with the next deliver after a behave without this. */
  startShow(): Promise<void> {
    return this.#start('show', {})
  }

  async #start(command: 'send' | 'show', behavior: { fail?: 'before' }): Promise<void> {
    this.t3.behave({ [command]: { isHeld: true, ...behavior } })
    const before = this.t3.calls(command).length
    this.world.advance(5)
    this.#wake()
    await until(`a ${command}`, () => this.t3.calls(command).length > before)
  }

  /** Without the T3 database it stays uncertain whether the message arrived. */
  async finishSend(isUnclear = false): Promise<void> {
    const database = this.t3.t3Database
    if (isUnclear) renameSync(database, `${database}.away`)
    this.t3.behave({})
    await until('the end of the send', () => !this.app.db.get("SELECT 1 FROM messages WHERE state = 'sending'"))
    if (isUnclear) renameSync(`${database}.away`, database)
    await this.deliver()
  }

  /** As got, for one thread. */
  textsOf(thread: string): string[] {
    return this.t3.messages(thread).map(shortText)
  }

  /** What each thread got: +DEMO-1 for a ticket in Todo, !DEMO-1 for an urgent one, DEMO-1:text for a comment. */
  get got(): Record<string, string[]> {
    const threads = ['main', 'main-d', 'web', 'web-d', 'api', 'api-d', 'old', 'old-d', 'worker']
    const lists = threads.map((thread) => [thread, this.textsOf(thread)] as const)
    return Object.fromEntries(lists.filter(([, texts]) => texts.length > 0))
  }
}

function shortText(text: string): string {
  const [, urgent = ''] = /\nThe user made these tickets urgent:\n([^]*?)\n\n/.exec(text) ?? []
  const [, tickets = ''] = /\nTickets in Todo:\n([^]*?)\n\n/.exec(text) ?? []
  const keys = (list: string, sign: string) => [...list.matchAll(/^- ([A-Z]+-\d+)/gm)].map(([, key]) => `${sign}${key}`)
  const comments = [...text.matchAll(/^Comment from the user on ([A-Z]+-\d+).*:\n(.*)$/gm)].map(([, key, body]) => `${key}:${body}`)
  const parts = [...keys(tickets, '+'), ...keys(urgent, '!'), ...comments]
  const [, missing] = /^The sub-project (.*) has no orchestrator chat now, so you get its messages\.$/m.exec(text) ?? []
  const body = parts.length > 0 ? parts.join(' ') : text.split('\n', 1)[0]!
  return missing === undefined ? body : `${body} for ${missing}`
}

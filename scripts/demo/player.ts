// Plays the stories of the demo board: each step runs at its own time, so the board saves believable times.
import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUMAN, type Actor, type App } from '../../src/server/app.ts'
import { archiveTicket } from '../../src/server/archive.ts'
import { addCommits } from '../../src/server/commits.ts'
import { addDoc, updateDoc } from '../../src/server/docs.ts'
import { saveDraft } from '../../src/server/drafts.ts'
import { uploadMedia } from '../../src/server/media.ts'
import { projectById } from '../../src/server/projects.ts'
import { answerQuestion, askQuestion, type NewQuestion } from '../../src/server/questions.ts'
import { addComment, claimTicket, createTicket, moveTicket, type NewTicket } from '../../src/server/tickets.ts'
import type { Delivery, DraftContent, Status } from '../../src/shared/types.ts'
import { DEMO_NOW, setTime } from './clock.ts'

const MEDIA = fileURLToPath(new URL('.', import.meta.url))

export const HOUR = 60
export const DAY = 24 * HOUR

export interface TicketFields extends Partial<Pick<NewTicket, 'description' | 'tags' | 'priority' | 'status' | 'startAt'>> {
  /** Names of files in this folder. */
  files?: string[]
  /** An agent made the ticket. */
  byAgent?: boolean
}

export interface QuestionFields extends Partial<Pick<NewQuestion, 'context' | 'recommended' | 'blocking'>> {
  files?: string[]
  /** The answer of the user: an option or own words. */
  answer?: { ago: number } & ({ option: number } | { text: string })
}

export function agent(threadId: string | null): Actor {
  return { type: 'agent', threadId }
}

/** All times are minutes before the present of the demo board. */
export class Player {
  readonly app: App
  readonly #steps: { ago: number; run: () => unknown }[] = []

  constructor(app: App) {
    this.app = app
  }

  at(ago: number, run: () => unknown): void {
    this.#steps.push({ ago, run })
  }

  /** Runs all steps in the order of their time. */
  async play(): Promise<void> {
    for (const { ago, run } of this.#steps.toSorted((a, b) => b.ago - a.ago)) {
      setTime(DEMO_NOW - ago * 60_000)
      await run()
    }
    this.#steps.length = 0
    setTime(DEMO_NOW)
  }

  /** The user started a new ticket and left the form. */
  draft(ago: number, content: Partial<DraftContent>, files: string[] = []): void {
    this.at(ago, async () => {
      saveDraft(this.app, HUMAN, crypto.randomUUID(), {
        title: '',
        description: '',
        projectId: '',
        parentKey: null,
        status: 'todo',
        priority: 'medium',
        startInput: '',
        tags: [],
        tagInput: '',
        ...content,
        baseVersion: 0,
        seq: 1,
        writer: crypto.randomUUID(),
        mediaIds: await uploadAll(this.app, files),
      })
    })
  }

  project(id: string): ProjectStory {
    return new ProjectStory(this, id)
  }
}

export class ProjectStory {
  readonly player: Player
  readonly id: string
  /** All subagents of the orchestrator chat use its thread id. */
  readonly chat: Actor

  constructor(player: Player, id: string) {
    this.player = player
    this.id = id
    this.chat = agent(`${id}-chat-1`)
  }

  ticket(ago: number, title: string, fields: TicketFields = {}, parent?: TicketStory): TicketStory {
    const story = new TicketStory(this)
    const { files = [], byAgent, ...values } = fields
    this.player.at(ago, async () => {
      const { app } = this.player
      const mediaIds = await uploadAll(app, files)
      const ticket = createTicket(app, byAgent ? this.chat : HUMAN, {
        clientId: null,
        projectId: this.id,
        title,
        description: '',
        status: 'todo',
        tags: [],
        claim: false,
        ...values,
        mediaIds,
        ...(parent ? { parentKey: parent.key } : {}),
      })
      story.key = ticket.key
      markSent(app, ticket.delivery)
    })
    return story
  }

  ask(ago: number, question: string, options: string[], fields: QuestionFields = {}, ticket?: TicketStory): void {
    const { files = [], answer, ...values } = fields
    const { player } = this
    let key = ''
    player.at(ago, async () => {
      key = askQuestion(player.app, this.chat, projectById(player.app, this.id), {
        question,
        options,
        context: '',
        recommended: null,
        blocking: false,
        ...values,
        ticketKey: ticket?.key ?? null,
        mediaIds: await uploadAll(player.app, files),
      }).key
    })
    if (!answer) return
    const { ago: answeredAgo, ...content } = answer
    player.at(answeredAgo, () => markSent(player.app, answerQuestion(player.app, HUMAN, key, content).delivery))
  }
}

export class TicketStory {
  key = ''
  readonly #project: ProjectStory

  constructor(project: ProjectStory) {
    this.#project = project
  }

  get #app(): App {
    return this.#project.player.app
  }

  #at(ago: number, run: () => unknown): this {
    this.#project.player.at(ago, run)
    return this
  }

  claim(ago: number, threadId?: string): this {
    return this.#at(ago, () => claimTicket(this.#app, threadId ? agent(threadId) : this.#project.chat, this.key, false))
  }

  /** A comment of an agent. */
  agent(ago: number, body: string, files: string[] = []): this {
    return this.#at(ago, async () =>
      addComment(this.#app, this.#project.chat, this.key, {
        clientId: null,
        body,
        mediaIds: await uploadAll(this.#app, files),
      }),
    )
  }

  /** A comment of the user. */
  user(ago: number, body: string): this {
    return this.#at(ago, () =>
      markSent(this.#app, addComment(this.#app, HUMAN, this.key, { clientId: null, body, mediaIds: [] }).delivery),
    )
  }

  move(ago: number, status: Status, body?: string, files: string[] = []): this {
    return this.#at(ago, async () => {
      const comment = body === undefined ? undefined : { body, mediaIds: await uploadAll(this.#app, files) }
      moveTicket(this.#app, this.#project.chat, this.key, { status, comment })
    })
  }

  /** More than one body gives more than one version. */
  doc(ago: number, title: string, ...bodies: [string, ...string[]]): this {
    return this.#at(ago, () => {
      const [first, ...updates] = bodies
      const { key } = addDoc(this.#app, this.#project.chat, this.key, { title, body: first })
      for (const body of updates) updateDoc(this.#app, this.#project.chat, key, { body })
    })
  }

  commit(ago: number, subject: string, files: string[]): this {
    return this.#at(ago, () =>
      addCommits(this.#app, this.#project.chat, this.key, [
        {
          hash: createHash('sha1').update(subject).digest('hex'),
          subject,
          patchId: null,
          files,
          committedAt: new Date().toISOString(),
        },
      ]),
    )
  }

  ask(ago: number, question: string, options: string[], fields?: QuestionFields): this {
    this.#project.ask(ago, question, options, fields, this)
    return this
  }

  /** The sub-tickets are ordinary stories. */
  part(ago: number, title: string, fields: TicketFields = {}): TicketStory {
    return this.#project.ticket(ago, title, { byAgent: true, ...fields }, this)
  }

  archive(ago: number): this {
    return this.#at(ago, () => archiveTicket(this.#app, HUMAN, this.key))
  }
}

/** Replaces the work of the outbox. The chat of the project got the message at once. */
export function markSent(app: App, delivery: Delivery | null): void {
  setDelivery(app, delivery, 'sent', null)
}

export function setDelivery(
  app: App,
  delivery: Delivery | null,
  state: 'sent' | 'failed' | 'uncertain',
  error: string | null,
): void {
  if (!delivery) return
  app.db.run(
    `UPDATE messages SET state = ?, error = ?, attempts = 1, first_attempt_at = created_at, attempt_at = created_at,
       thread_id = COALESCE((SELECT thread_id FROM questions WHERE number = question_number),
         (SELECT orchestrator_thread_id FROM projects WHERE id = project_id))
     WHERE id = ?`,
    state,
    error,
    delivery.id,
  )
}

async function uploadAll(app: App, files: string[]): Promise<string[]> {
  const ids: string[] = []
  for (const name of files) {
    const file = join(MEDIA, name)
    const headers = { 'x-file-name': encodeURIComponent(basename(file)), 'content-length': String(statSync(file).size) }
    const request = Object.assign(createReadStream(file), { headers }) as unknown as IncomingMessage
    ids.push((await uploadMedia(app, HUMAN, request)).id)
  }
  return ids
}

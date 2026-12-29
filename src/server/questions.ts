import { LIMITS, type Answer, type Question, type QuestionStatus } from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import { now } from './db.ts'
import { createDelivery, deliveryOf } from './deliveries.ts'
import { AppError, badRequest, conflict, notFound } from './errors.ts'
import { assignMedia, mediaOf, removeFilesAfterCommit, toMedia } from './media.ts'
import { notifyQuestion, readQuestionNotification } from './notifications.ts'
import { projectLabel, threadLink, type ProjectRow } from './projects.ts'
import { ticketById, ticketByKey } from './tickets.ts'

interface QuestionRow {
  number: number
  project_id: string
  thread_id: string
  ticket_id: number | null
  question: string
  context: string
  options_json: string
  recommended: number | null
  blocking: number
  status: QuestionStatus
  answer_option: number | null
  answer_text: string | null
  withdraw_reason: string | null
  created_at: string
  closed_at: string | null
}

export function questionByNumber(app: App, number: number): QuestionRow {
  const row = app.db.get<QuestionRow>('SELECT * FROM questions WHERE number = ?', number)
  if (!row) throw notFound(`Question Q-${number} does not exist`)
  return row
}

function questionByKey(app: App, key: string): QuestionRow {
  const match = /^q-(\d{1,15})$/i.exec(key)
  if (!match) throw notFound(`Question ${key} does not exist`)
  return questionByNumber(app, Number(match[1]))
}

export function answerOf(row: QuestionRow): Answer | null {
  if (row.answer_option !== null) {
    return { option: row.answer_option, text: optionsOf(row)[row.answer_option]! }
  }
  return row.answer_text === null ? null : { option: null, text: row.answer_text }
}

function optionsOf(row: QuestionRow): string[] {
  return JSON.parse(row.options_json) as string[]
}

function toQuestion(app: App, actor: Actor, row: QuestionRow): Question {
  return {
    key: `Q-${row.number}`,
    projectId: row.project_id,
    ticketKey: row.ticket_id === null ? null : ticketById(app, row.ticket_id)!.key,
    thread: { id: row.thread_id, link: threadLink(app, row.thread_id) },
    question: row.question,
    context: row.context,
    options: optionsOf(row),
    recommended: row.recommended,
    blocking: row.blocking === 1,
    status: row.status,
    answer: answerOf(row),
    withdrawReason: row.withdraw_reason,
    delivery: deliveryOf(app, 'question_number', row.number),
    media: mediaOf(app, 'question_id', row.number).map((item) => toMedia(app, item, actor)),
    createdAt: row.created_at,
    closedAt: row.closed_at,
  }
}

export function getQuestion(app: App, actor: Actor, key: string): Question {
  return toQuestion(app, actor, questionByKey(app, key))
}

/** Answers that did not arrive come first, then blocking questions, then open ones. */
export function listQuestions(
  app: App,
  actor: Actor,
  filter: { status: QuestionStatus | null; projectId: string | null },
): Question[] {
  return app.db
    .all<QuestionRow>(
      `SELECT q.* FROM questions q LEFT JOIN deliveries d ON d.question_number = q.number
       WHERE (:status IS NULL OR q.status = :status) AND (:project IS NULL OR q.project_id = :project)
       ORDER BY CASE
           WHEN d.state IN ('failed', 'uncertain') OR (d.state IN ('pending', 'sending') AND d.error IS NOT NULL) THEN 0
           WHEN q.status = 'open' AND q.blocking THEN 1
           WHEN q.status = 'open' THEN 2
           ELSE 3 END,
         q.number DESC`,
      { status: filter.status, project: filter.projectId },
    )
    .map((row) => toQuestion(app, actor, row))
}

export function questionsOfTicket(app: App, actor: Actor, ticketId: number): Question[] {
  return app.db
    .all<QuestionRow>('SELECT * FROM questions WHERE ticket_id = ? ORDER BY number DESC', ticketId)
    .map((row) => toQuestion(app, actor, row))
}

/** The thread waits for the user: a question is open, or its answer is still on the way. */
export function hasOpenQuestion(app: App, threadId: string): boolean {
  const row = app.db.get(
    `SELECT 1 FROM questions q LEFT JOIN deliveries d ON d.question_number = q.number
     WHERE q.thread_id = ? AND (q.status = 'open' OR d.state IN ('pending', 'sending', 'failed', 'uncertain'))`,
    threadId,
  )
  return row !== undefined
}

export interface NewQuestion {
  question: string
  context: string
  options: string[]
  recommended: number | null
  ticketKey: string | null
  blocking: boolean
  mediaIds: string[]
}

export function askQuestion(app: App, actor: Actor, project: ProjectRow, input: NewQuestion): Question {
  const threadId = requireThread(actor)
  if (input.options.length < LIMITS.minOptions || input.options.length > LIMITS.maxOptions) {
    throw badRequest(`A question needs ${LIMITS.minOptions} to ${LIMITS.maxOptions} options`)
  }
  if (input.recommended !== null && input.recommended >= input.options.length) {
    throw badRequest('The recommended option does not exist')
  }
  return app.db.tx(() => {
    const ticket = input.ticketKey === null ? null : ticketByKey(app, input.ticketKey)
    const projectId = ticket?.project_id ?? project.id
    const number = app.db.insert(
      `INSERT INTO questions (project_id, thread_id, ticket_id, question, context, options_json, recommended,
         blocking, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      projectId,
      threadId,
      ticket?.id ?? null,
      input.question,
      input.context,
      JSON.stringify(input.options),
      input.recommended,
      input.blocking ? 1 : 0,
      now(),
    )
    assignMedia(app, input.mediaIds, 'question_id', number)
    notifyQuestion(app, { number, projectId, text: input.question }, projectLabel(app, projectId))
    const row = questionByNumber(app, number)
    reportChange(app, row)
    return toQuestion(app, actor, row)
  })
}

function reportChange(app: App, row: QuestionRow): void {
  app.db.changed('questions', `Q-${row.number}`)
  const ticket = row.ticket_id === null ? undefined : ticketById(app, row.ticket_id)
  if (ticket) app.db.changed('tickets', ticket.key)
}

export function answerQuestion(
  app: App,
  actor: Actor,
  key: string,
  answer: { option: number } | { text: string },
): Question {
  requireHuman(actor)
  return app.db.tx(() => {
    const row = questionByKey(app, key)
    if (row.status !== 'open') throw conflict(`Q-${row.number} is already ${row.status}`)
    if ('option' in answer && answer.option >= optionsOf(row).length) throw badRequest('This option does not exist')
    app.db.run(
      "UPDATE questions SET status = 'answered', answer_option = ?, answer_text = ?, closed_at = ? WHERE number = ?",
      'option' in answer ? answer.option : null,
      'text' in answer ? answer.text : null,
      now(),
      row.number,
    )
    createDelivery(app, 'answer', row.number, row.thread_id)
    readQuestionNotification(app, row.number)
    reportChange(app, row)
    return toQuestion(app, actor, questionByNumber(app, row.number))
  })
}

export async function withdrawQuestion(
  app: App,
  actor: Actor,
  key: string,
  reason: string | null,
  findProjectId: () => Promise<string>,
): Promise<Question> {
  const threadId = requireThread(actor)
  const asked = questionByKey(app, key)
  if (asked.thread_id !== threadId && (await findProjectId()) !== asked.project_id) {
    throw new AppError('forbidden', `Q-${asked.number} belongs to another project`)
  }
  return app.db.tx(() => {
    const row = questionByNumber(app, asked.number)
    if (row.status === 'answered') {
      throw conflict(`Q-${row.number} is already answered: ${answerOf(row)!.text}`)
    }
    if (row.status === 'withdrawn') throw conflict(`Q-${row.number} is already withdrawn`)
    app.db.run(
      "UPDATE questions SET status = 'withdrawn', withdraw_reason = ?, closed_at = ? WHERE number = ?",
      reason,
      now(),
      row.number,
    )
    readQuestionNotification(app, row.number)
    reportChange(app, row)
    return toQuestion(app, actor, questionByNumber(app, row.number))
  })
}

export function deleteQuestion(app: App, actor: Actor, key: string, force: boolean): void {
  requireHuman(actor)
  app.db.tx(() => {
    const row = questionByKey(app, key)
    const state = deliveryOf(app, 'question_number', row.number)?.state
    if (!force && state && state !== 'sent' && state !== 'cancelled') {
      throw conflict(`The answer to Q-${row.number} is not delivered yet`, 'Use force to delete the question anyway.')
    }
    removeFilesAfterCommit(
      app,
      mediaOf(app, 'question_id', row.number).map(({ id }) => id),
    )
    app.db.run('DELETE FROM questions WHERE number = ?', row.number)
    reportChange(app, row)
    app.db.changed('notifications')
  })
}

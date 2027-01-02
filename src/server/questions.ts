import { type Answer, type AskedQuestion, type Question, type QuestionStatus } from '../shared/types.ts'
import { requireHuman, requireThread, type Actor, type App } from './app.ts'
import { callerArea, mainPart, subProjectOfThread } from './areas.ts'
import { now } from './db.ts'
import { AppError, badRequest, conflict, notFound } from './errors.ts'
import { checkOptions } from './input.ts'
import { assignMedia, mediaOf, removeFilesAfterCommit, toMedia } from './media.ts'
import { questionReportText, signInQuestion } from './messages.ts'
import { notifyQuestion, endQuestionNotification, pushNow } from './notifications.ts'
import {
  addAnswerMessage,
  addQuestionRequest,
  cancelQuestionRequest,
  deliveryOfQuestion,
  dropOwnAnswer,
  refreshChats,
  type OpenWakes,
} from './outbox.ts'
import { projectLabel, projectOfThread, threadRef, type ProjectRow } from './projects.ts'
import { workingChat } from './receivers.ts'
import { saveAsked, type SignInRow } from './sign-in-entries.ts'
import { closeSignIn } from './sign-ins.ts'
import { checkEndNotReached, standingById, standingKey, standingName } from './standing.ts'
import { reportTicket, subProjectOf, ticketById, ticketByKey } from './tickets.ts'

export interface QuestionRow {
  number: number
  project_id: string
  /** Empty for a question of a standing task or of the board itself. */
  thread_id: string
  standing_id: number | null
  ticket_id: number | null
  question: string
  context: string
  options_json: string
  recommended: number | null
  blocking: number
  dialog_thread_id: string | null
  dialog_message_id: number | null
  is_told: number
  is_passed_on: number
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
  const isPassedOn = row.is_passed_on === 1
  if (row.answer_option !== null) {
    return { isPassedOn, option: row.answer_option, text: optionsOf(row)[row.answer_option]! }
  }
  return row.answer_text === null ? null : { isPassedOn, option: null, text: row.answer_text }
}

export function optionsOf(row: QuestionRow): string[] {
  return JSON.parse(row.options_json) as string[]
}

function toQuestion(app: App, actor: Actor, row: QuestionRow, wakes?: OpenWakes): Question {
  const ticket = row.ticket_id === null ? null : ticketById(app, row.ticket_id)!
  return {
    key: `Q-${row.number}`,
    projectId: row.project_id,
    ticketKey: ticket?.key ?? null,
    subProject: ticket ? subProjectOf(ticket) : subProjectOfThread(app, row.project_id, row.thread_id),
    thread: row.thread_id ? threadRef(app, row.thread_id) : null,
    standing: row.standing_id === null ? null : { key: standingKey(row.standing_id), name: standingName(app, row.standing_id) },
    question: row.question,
    context: row.context,
    options: optionsOf(row),
    recommended: row.recommended,
    blocking: row.blocking === 1,
    status: row.status,
    answer: answerOf(row),
    withdrawReason: row.withdraw_reason,
    delivery: deliveryOfQuestion(app, row.number, wakes),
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
  const wakes: OpenWakes = new Map()
  return app.db
    .all<QuestionRow>(
      `SELECT q.* FROM questions q LEFT JOIN messages m ON m.question_number = q.number
       WHERE (:status IS NULL OR q.status = :status) AND (:project IS NULL OR q.project_id = :project)
       ORDER BY CASE
           WHEN m.state IN ('failed', 'uncertain') OR (m.state IN ('pending', 'sending') AND m.error IS NOT NULL) THEN 0
           WHEN q.status = 'open' AND q.blocking THEN 1
           WHEN q.status = 'open' THEN 2
           ELSE 3 END,
         q.number DESC`,
      { status: filter.status, project: filter.projectId },
    )
    .map((row) => toQuestion(app, actor, row, wakes))
}

export function questionsOfTicket(app: App, actor: Actor, ticketId: number, wakes?: OpenWakes): Question[] {
  return app.db
    .all<QuestionRow>('SELECT * FROM questions WHERE ticket_id = ? ORDER BY number DESC', ticketId)
    .map((row) => toQuestion(app, actor, row, wakes))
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

export function askQuestion(app: App, actor: Actor, project: ProjectRow, input: NewQuestion): AskedQuestion {
  const threadId = requireThread(actor)
  refreshChats(app)
  return app.db.tx(() => {
    const row = insertQuestion(app, { projectId: project.id, threadId, standingId: null }, input)
    const chat = input.blocking ? workingChat(app, callerArea(app, project.id, threadId) ?? mainPart(project.id)) : null
    if (chat) {
      const id = chat.chat === threadId ? null : addQuestionRequest(app, chat.area, chat.chat)
      app.db.run('UPDATE questions SET dialog_thread_id = ?, dialog_message_id = ? WHERE number = ?', chat.chat, id, row.number)
    } else if (input.blocking) tellQuestion(app, row.number)
    const keys = chat?.chat === threadId ? openBlockingKeys(app, threadId) : []
    const instructions = questionReportText(app.command, input.blocking, chat?.chat ?? null, threadId, keys)
    return { ...toQuestion(app, actor, row), instructions }
  })
}

export function openBlockingKeys(app: App, chat: string): string[] {
  return app.db.all<{ number: number }>(
    "SELECT number FROM questions WHERE status = 'open' AND blocking = 1 AND dialog_thread_id = ? ORDER BY number",
    chat,
  ).map(({ number }) => `Q-${number}`)
}

export function tellQuestion(app: App, number: number): void {
  if (!app.db.run('UPDATE questions SET is_told = 1 WHERE number = ? AND is_told = 0', number)) return
  pushNow(app, `question:${number}`)
  app.log('info', 'question.told', { key: `Q-${number}` })
}

export function askForSignIn(app: App, row: Pick<SignInRow, 'name' | 'project_id'>): void {
  const from = { projectId: row.project_id, threadId: '', standingId: null }
  const { number } = insertQuestion(app, from, {
    ...signInQuestion(row.name), recommended: null, ticketKey: null, blocking: true, mediaIds: [],
  })
  saveAsked(app, row.name, number)
  tellQuestion(app, number)
}

/** A worker of a standing task asks. The answer goes to the next worker. Returns the number. */
export function askStandingQuestion(app: App, task: { id: number; project_id: string }, input: NewQuestion): number {
  return app.db.tx(() => insertQuestion(app, { projectId: task.project_id, threadId: '', standingId: task.id }, input).number)
}

function insertQuestion(
  app: App,
  from: { projectId: string; threadId: string; standingId: number | null },
  input: NewQuestion,
): QuestionRow {
  checkOptions(input.options, input.recommended)
  const ticket = input.ticketKey === null ? null : ticketByKey(app, input.ticketKey)
  const projectId = ticket?.project_id ?? from.projectId
  const number = app.db.insert(
    `INSERT INTO questions (project_id, thread_id, standing_id, ticket_id, question, context, options_json, recommended,
       blocking, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    projectId,
    from.threadId,
    from.standingId,
    ticket?.id ?? null,
    input.question,
    input.context,
    JSON.stringify(input.options),
    input.recommended,
    input.blocking ? 1 : 0,
    now(),
  )
  assignMedia(app, { type: 'agent', threadId: from.threadId }, input.mediaIds, 'question_id', number)
  const push = input.blocking && from.standingId === null ? 'none' : 'held'
  notifyQuestion(app, { number, projectId, text: input.question }, projectLabel(app, projectId), push)
  const row = questionByNumber(app, number)
  reportChange(app, row)
  return row
}

function reportChange(app: App, row: QuestionRow): void {
  app.db.changed('questions', `Q-${row.number}`)
  const ticket = row.ticket_id === null ? undefined : ticketById(app, row.ticket_id)
  if (ticket) reportTicket(app, ticket)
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
    // No worker would read the answer.
    if (row.standing_id !== null) checkEndNotReached(standingById(app, row.standing_id))
    if ('option' in answer && answer.option >= optionsOf(row).length) throw badRequest('This option does not exist')
    const fromBoard = !row.thread_id && row.standing_id === null
    if (fromBoard && 'text' in answer) throw badRequest('Choose one of the two options.')
    saveAnswer(app, row, answer, false)
    if (fromBoard && 'option' in answer && answer.option === 0) {
      const entry = signInOfQuestion(app, row.number)
      if (entry) closeSignIn(app, entry.name, null)
    }
    return toQuestion(app, actor, questionByNumber(app, row.number))
  })
}

function signInOfQuestion(app: App, number: number): { name: string } | undefined {
  return app.db.get('SELECT name FROM sign_ins WHERE question_number = ?', number)
}

/** A longer question can start with the same words. Context starts on a new line. */
function matchesQuestion(dialog: string, key: string, question: string): boolean {
  const normalize = (text: string) => text.trim().replace(/\s+/g, ' ')
  const expected = normalize(question)
  const text = dialog.trimStart().slice(key.length).trimStart().replace(/^[:.\u2013\u2014]/, '')
  let prefix = ''
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    prefix = normalize(`${prefix} ${line}`)
    if (prefix === expected) return true
    if (!expected.startsWith(prefix)) return false
  }
  return false
}

/** The caller supplies only the key. The words must come from the newest matching dialog. */
export function passOnAnswer(app: App, actor: Actor, key: string): { question: Question; isOwn: boolean } {
  refreshChats(app)
  return app.db.tx(() => {
    const thread = requireThread(actor)
    const row = questionByKey(app, key)
    const subject = `Q-${row.number}`
    if (row.dialog_thread_id !== thread) {
      throw new AppError('forbidden', `${subject} did not go to this chat, so this thread cannot pass on an answer.`)
    }
    if (row.status === 'answered') {
      throw conflict(`${subject} is already answered: ${answerOf(row)!.text}. That answer counts. Tell nobody the other one.`)
    }
    if (row.status === 'withdrawn') throw conflict(`${subject} is already withdrawn. Tell nobody the answer.`)
    const dialogs = app.t3db.dialogsAbout(thread, subject, row.created_at)
    if (!dialogs) {
      throw new AppError('unavailable', 'The T3 Code database cannot be read, so the board cannot check these words. ' +
        'Try once more. If it still fails, tell the user to answer on the board.')
    }
    const dialog = dialogs.at(-1)
    const words = dialog?.answer
    if (!words || !matchesQuestion(dialog.question, subject, row.question) || app.db.get(
      'SELECT 1 FROM messages WHERE thread_id = ? AND first_attempt_at >= ? AND instr(?, ref) > 0',
      thread, row.created_at, words.join(', '),
    )) {
      throw conflict(`The newest dialog about ${subject} in this thread has no answer that the board can use. ` +
        `The question of the dialog must start with the key and the exact text: "${subject} ${row.question}". Context starts on a new line. ` +
        'If the user answered a moment ago, try once more. Else the question stays open. Tell the user to answer it on the board.')
    }
    const options = optionsOf(row)
    const text = words.join(', ')
    let option = words.length === 1 ? options.indexOf(text) : -1
    if (words.length === 1 && option < 0) option = options.indexOf(text.replace(/ \(recommended\)$/i, ''))
    const id = saveAnswer(app, row, option < 0 ? { text } : { option }, true)
    const isOwn = thread === row.thread_id && id !== null && dropOwnAnswer(app, id, thread)
    return { question: toQuestion(app, actor, questionByNumber(app, row.number)), isOwn }
  })
}

function saveAnswer(app: App, row: QuestionRow, answer: { option: number } | { text: string }, isPassedOn: boolean): number | null {
  app.db.run(
    `UPDATE questions SET status = 'answered', answer_option = ?, answer_text = ?, closed_at = ?, is_passed_on = ?
     WHERE number = ?`,
    'option' in answer ? answer.option : null,
    'text' in answer ? answer.text : null,
    now(),
    Number(isPassedOn),
    row.number,
  )
  let id = null
  if (row.standing_id !== null) addAnswerNews(app, row.standing_id, questionByNumber(app, row.number))
  else if (row.thread_id) id = addAnswerMessage(app, row.project_id, row.number)
  endQuestionNotification(app, row.number)
  cancelQuestionRequest(app, row.dialog_message_id)
  reportChange(app, row)
  return id
}

/** The next worker of the standing task gets the answer. */
function addAnswerNews(app: App, standingId: number, row: QuestionRow): void {
  app.db.run(
    'INSERT INTO standing_news (standing_id, question_number, body, created_at) VALUES (?, ?, ?, ?)',
    standingId,
    row.number,
    answerOf(row)!.text,
    now(),
  )
}

export async function withdrawQuestion(
  app: App,
  actor: Actor,
  key: string,
  reason: string | null,
): Promise<Question> {
  const threadId = requireThread(actor)
  const asked = questionByKey(app, key)
  const entry = signInOfQuestion(app, asked.number)
  if (entry) throw conflict(`The board asked this itself. Run ${app.command} sign-in done ${entry.name}.`)
  if (asked.thread_id !== threadId && (await projectOfThread(app, threadId)) !== asked.project_id) {
    throw new AppError('forbidden', `Q-${asked.number} belongs to another project`)
  }
  return app.db.tx(() => {
    const row = questionByNumber(app, asked.number)
    if (row.status === 'answered') {
      throw conflict(`Q-${row.number} is already answered: ${answerOf(row)!.text}`)
    }
    if (row.status === 'withdrawn') throw conflict(`Q-${row.number} is already withdrawn`)
    withdraw(app, row, reason)
    return toQuestion(app, actor, questionByNumber(app, row.number))
  })
}

export function withdrawSignInQuestion(app: App, number: number | null, reason: string): void {
  if (number === null) return
  const row = questionByNumber(app, number)
  if (row.status === 'open') withdraw(app, row, reason)
}

function withdraw(app: App, row: QuestionRow, reason: string | null): void {
  app.db.run(
    "UPDATE questions SET status = 'withdrawn', withdraw_reason = ?, closed_at = ? WHERE number = ?",
    reason,
    now(),
    row.number,
  )
  endQuestionNotification(app, row.number)
  cancelQuestionRequest(app, row.dialog_message_id)
  reportChange(app, row)
}

/** The standing task ended, so no worker would read an answer. In the transaction of the caller. */
export function withdrawStandingQuestions(app: App, standingId: number, reason: string): void {
  const open = app.db.all<QuestionRow>("SELECT * FROM questions WHERE standing_id = ? AND status = 'open'", standingId)
  for (const row of open) withdraw(app, row, reason)
}

export function deleteQuestion(app: App, actor: Actor, key: string, force: boolean): void {
  requireHuman(actor)
  app.db.tx(() => {
    const row = questionByKey(app, key)
    const state = deliveryOfQuestion(app, row.number)?.state
    const isWaiting = app.db.get('SELECT 1 FROM standing_news WHERE question_number = ?', row.number) !== undefined
    if (!force && (isWaiting || (state && state !== 'sent' && state !== 'cancelled'))) {
      throw conflict(`The answer to Q-${row.number} is not delivered yet`, 'Use force to delete the question anyway.')
    }
    removeFilesAfterCommit(
      app,
      mediaOf(app, 'question_id', row.number).map(({ id }) => id),
    )
    app.db.run('DELETE FROM questions WHERE number = ?', row.number)
    cancelQuestionRequest(app, row.dialog_message_id)
    reportChange(app, row)
    app.db.changed('notifications')
  })
}

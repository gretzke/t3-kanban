import { setTimeout as sleep } from 'node:timers/promises'
import { compareTickets } from '../shared/order.ts'
import type { Delivery, DeliveryState, DispatcherNote, Priority, Status } from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { areaOf, AREAS, areasWithChat, areaOfTicket, isDispatcherNow, type AreaId } from './areas.ts'
import { isInactiveChat, savedState, saveChatStates } from './chats.ts'
import { now } from './db.ts'
import { isWorkingChat, needsUser } from './dialogs.ts'
import { AppError, conflict, messageOf, notFound, UNREADABLE_THREADS } from './errors.ts'
import { mediaOf, mediaPath } from './media.ts'
import {
  canStall,
  clearLoss,
  countWake,
  currentDispatcher,
  goneLoss,
  isDispatcher,
  isQuiet,
  isShown,
  keepsAll,
  MAX_WAKES,
  nextLoss,
  receivedSignInRule,
  refreshWakes,
  reportReceivers,
  saveLoss,
  treeOf,
  type DispatcherRow,
} from './losses.ts'
import {
  answerMessage,
  boardMessage,
  lossMessage,
  newReference,
  noteMessage,
  questionRequestMessage,
  roleMessage,
  signInDoneMessage,
  signInMessage,
  stallMessage,
  subProjectMessage,
  tokenSaverMessage,
  wakeMessage,
  withTokenSaverNotice,
  type End,
  type TicketStart,
  type WakeReason,
} from './messages.ts'
import {
  endDeliveryNotifications,
  moveDeliveryNotifications,
  notifyNotDelivered,
  releaseDeliveryNotifications,
} from './notifications.ts'
import {
  areaLabel,
  projectById,
  projectLabel,
  projectView,
  showThread,
  subProjectById,
  subProjectIn,
  threadRef,
} from './projects.ts'
import { answerOf, askForSignIn, openBlockingKeys, questionByNumber, tellQuestion, type QuestionRow } from './questions.ts'
import { receivingArea, withReceivers } from './receivers.ts'
import { tokenSaverChoice } from './settings.ts'
import { tokenSaverLevel } from './token-saver-state.ts'
import { canAsk, KEPT_WAIT_MS, openSignIns, signInOfMessage, type Waiter } from './sign-in-entries.ts'
import { isAwake, isStillStalled, type Stall, type StallRow } from './stalls.ts'
import { MAX_SENDS, stepBeforeRepeat, type StartFacts, type Step } from './start-step.ts'
import {
  applyStep,
  countSend,
  decideStart,
  followMessages,
  IS_ANNOUNCEMENT,
  makeLate,
  resetStart,
  sendsOfStart,
  type StartRow,
  startsOfMessage,
} from './starts.ts'
import { isAgentBusy, SchemaError, type T3Agent } from './t3-agents.ts'
import type { T3Calls } from './t3-cli.ts'
import { agentsSince, renewalCommand, searchStart, type ChatState, type LastTurn, type RenewalCommand } from './t3-db.ts'
import { parentOf, reportTicket, STANDING_NAME, standingOf, ticketById, type TicketRow } from './tickets.ts'

/*
 * The messages of the board to T3 threads. A message is saved in the transaction that makes the
 * reason for it, and a worker sends it. Each message has a unique reference, so that the T3 Code
 * database can tell whether an unclear send arrived.
 */

const MAX_ITEMS = 20
const MAX_ATTEMPTS = 5
const FAILURES_BEFORE_NOTIFICATION = 3
const UNCERTAIN = 'The T3 Code database cannot be read, so it is not known whether the message arrived'
const UNREADABLE = 'The T3 Code database cannot be read'
const NOT_ARRIVED = 'The message did not arrive in the thread'
const OFFLINE = 'This Mac has no internet connection. The board sends the message when it is back.'
const PROJECT_GONE = 'The project is archived or deleted in T3 Code.'
const INTERNAL_ERROR = 'Internal error. See logs/server.log.'

/**
 * What a board message is about: tickets, tickets that were started by their time, agents that stalled, a message of
 * the chat to its dispatcher, the loss of the dispatcher, a new sub-project for the main orchestrator, or what the chat
 * of a sub-project is responsible for. Clear is the command that empties the context of a dispatcher, and wake is the
 * message that starts it again. An ended sign-in has one request and one message for each waiter when it is done.
 * Blocking questions of one chat share a request for a dialog.
 * A change of token saver mode goes to each area with busy agents. The kinds never share a message.
 */
type News =
  | 'tickets' | 'starts' | 'stalls' | 'notes' | 'loss' | 'sub_project' | 'role' | 'clear' | 'wake'
  | 'sign_in' | 'sign_in_done' | 'token_saver' | 'questions'

/** No screen shows these, so they never fail and never need the user. They wait until their arrival is certain. */
const UNTIL_ARRIVAL: (News | null)[] = [
  'stalls', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake', 'sign_in', 'sign_in_done', 'token_saver', 'questions',
]
/** The Mac must be online before their send, because the turn would only fail. */
const NEEDS_CONNECTION: (News | null)[] = ['starts', 'loss', 'clear', 'wake', 'sign_in', 'questions']

interface MessageRow {
  id: number
  kind: 'board' | 'answer'
  project_id: string
  /** The part of the project that the message is about. Null for the main part and for a message with an asker. */
  sub_project_id: number | null
  question_number: number | null
  waiter_id: string | null
  /** The thread that asked a question or waited for a sign-in. */
  asker_id: string | null
  has_sign_in_rule: number
  /** Target of the last attempt. */
  thread_id: string | null
  /** The area of this target at that time. Null is the main part. */
  receiver_sub_project_id: number | null
  /**
   * Target of the next attempt. Null if the area has no orchestrator chat that works, or for a note of the chat
   * without a dispatcher.
   */
  target: string | null
  /** The area whose receivers count: the one of the message, or of the thread that asked. Null for any other thread. */
  area_project_id: string | null
  area_sub_project_id: number | null
  /** Null for the main part. */
  area_name: string | null
  area_deleted: number
  hidden: number | null
  own_chat: string | null
  /** The area that gets the tickets of this area now. Null is the main part. */
  receiving_id: number | null
  /** The area of the target. */
  target_area_id: number | null
  /** The registered chat of the area itself. Null without one. */
  own_state: ChatState | null
  /** The one of the receiving area. */
  to_state: ChatState | null
  /** The registered chat that does not work, or the one of the receiver. Null without one. */
  chat_state: ChatState | null
  /** The name of the sub-project with this chat. */
  chat_name: string | null
  /** The board starts a chat for the area that gets the messages, because somebody ordered it. */
  to_ordered: number
  /** The message is about an area that has no receiver, so the main part gets it. */
  is_for_main: number
  /** The target is the dispatcher of an area now. */
  to_dispatcher: number
  /** The reason why this dispatcher is lost. */
  target_loss: DispatcherRow['lost_reason']
  ref: string
  state: DeliveryState
  /** Sends since the user last ordered a retry. */
  attempts: number
  /** Tries in a row that did not send the message, for the wait before the next one. */
  failures: number
  /** Retries of the user. */
  retries: number
  /** The user ordered a retry although it is not known whether the message arrived. */
  send_anyway: number
  waits_for_input: number
  /** Null for an answer. */
  news: News | null
  /** A note, a clear command, a WakeReason or the name of a sign-in that is done. */
  body: string | null
  /** The note is of a dispatcher that handed over, and not of the chat. */
  from_dispatcher: number
  /** It has a ticket item of an urgent ticket. Such a message has no quiet time and goes first. */
  is_urgent: number
  /** The earliest attempt, also if the clock jumped back. Never cleared. The message can have arrived since then. */
  first_attempt_at: string | null
  attempt_at: string | null
  next_try_at: string
  error: string | null
  created_at: string
}

/** For an answer or a sign-in that is done, use the area whose chat or dispatcher the asker is or was. */
const ASKER = 'COALESCE(questions.thread_id, messages.waiter_id)'
const MESSAGES = `SELECT messages.*, ${ASKER} AS asker_id, asker.lost_reason AS asker_loss,
      CASE WHEN ${ASKER} IS NULL THEN messages.project_id
        ELSE COALESCE(former.chat_of, asker.project_id) END AS area_project_id,
      CASE WHEN ${ASKER} IS NULL THEN messages.sub_project_id
        WHEN former.thread_id IS NOT NULL THEN former.chat_sub_project_id
        ELSE asker.sub_project_id END AS area_sub_project_id
    FROM messages LEFT JOIN questions ON questions.number = question_number
      LEFT JOIN dispatchers asker ON asker.thread_id = ${ASKER}
      LEFT JOIN threads former ON former.thread_id = ${ASKER} AND former.chat_of IS NOT NULL`

/**
 * Tickets and comments go to the receiver of their area, see receivers.ts. News about the agents of an area stay in
 * this area. A note of a dispatcher that handed over can also go to the chat. The messages that start a dispatcher go to
 * the registered one, also if it is lost, but they wait for a settled chat and for one that somebody ordered.
 *
 * An answer goes to the thread that asked. But if that is or was the chat or the dispatcher of an area, it goes to the
 * thread that now gets the messages of this area. The question can be about another project. A hidden project keeps
 * the reply with its own chat if that chat asked. Without a receiver the answer goes to the thread that asked, except
 * if it handed over, it is the registered chat, the user settled the registered chat or the board starts a new chat.
 * The same rules apply to a sign-in that is done, but a working chat that waited gets the message itself. A request
 * to open the dialog goes only to the chat of its area.
 */
const SELECT_MESSAGE = `SELECT m.*, d.thread_id IS NOT NULL AS to_dispatcher, d.lost_reason AS target_loss,
    target IS NOT NULL AND area_sub_project_id IS NOT NULL AND target_area_id IS NULL
      AND target IN (main_works_chat, main_works_dispatcher) AS is_for_main
  FROM (SELECT *,
      CASE WHEN asker_id IS NOT NULL THEN CASE
          WHEN news = 'sign_in_done' AND hidden = 0 AND own_works_chat = asker_id THEN asker_id
          WHEN area_project_id IS NULL THEN asker_id
          WHEN hidden = 1 AND own_chat = asker_id THEN own_works_chat
          ELSE COALESCE(to_works_dispatcher, CASE WHEN hidden = 0 THEN to_works_chat END,
            CASE WHEN chat_state IS NOT 'settled' AND own_chat IS NOT asker_id AND NOT to_ordered
              AND asker_loss IS NOT 'handed_over' THEN asker_id END) END
        WHEN news = 'notes' AND from_dispatcher = 0 THEN own_works_dispatcher
        WHEN news IN ('stalls', 'token_saver', 'notes') THEN COALESCE(own_works_dispatcher, own_works_chat)
        WHEN news = 'questions' THEN CASE WHEN hidden = 0 THEN own_works_chat END
        WHEN news IN ('loss', 'role', 'sign_in') THEN own_works_chat
        WHEN news IN ('clear', 'wake') THEN CASE WHEN own_state IS NOT 'settled' AND NOT own_ordered THEN own_dispatcher END
        WHEN news = 'sub_project' THEN COALESCE(main_works_dispatcher, main_works_chat)
        ELSE COALESCE(to_works_dispatcher, to_works_chat) END AS target,
      CASE WHEN news IN ('stalls', 'token_saver', 'notes', 'loss', 'role', 'clear', 'wake', 'sign_in', 'questions') THEN area_sub_project_id
        WHEN news = 'sub_project' THEN NULL ELSE receiving_id END AS target_area_id,
      EXISTS (SELECT 1 FROM message_items i JOIN tickets t ON t.id = i.ticket_id WHERE i.message_id = messages.id
        AND i.comment_id IS NULL AND i.is_obsolete = 0 AND t.priority = 'urgent' AND t.archived_at IS NULL) AS is_urgent
    FROM (SELECT *, COALESCE(NULLIF(own_state, 'live'), to_state) AS chat_state,
        CASE WHEN own_state <> 'live' OR receiving_id IS NOT NULL THEN area_name END AS chat_name
      FROM (${withReceivers(MESSAGES)})) messages) m
    LEFT JOIN dispatchers d ON d.thread_id = m.target AND ${isDispatcherNow('d.thread_id')}`

/** The message still waits for its arrival, or its arrival is not certain. */
const IS_LIVE = "state IN ('pending', 'sending', 'failed', 'uncertain')"

function messageById(app: App, id: number): MessageRow | undefined {
  return app.db.get<MessageRow>(`${SELECT_MESSAGE} WHERE m.id = ?`, id)
}

/* Items. All functions of this part run in the transaction of the caller. */

/** The area whose chat or dispatcher gets the messages about the ticket now. Null is the main part. */
export function receiverOfTicket(app: App, ticketId: number): number | null {
  return receivingArea(app, areaOfTicket(app, ticketId))
}

/** A message to the same receiver has the ticket in an item of this kind, and it is in one of these states. */
function isTold(app: App, ticketId: number, kind: string, states: string): boolean {
  const receiver = receiverOfTicket(app, ticketId)
  const messages = app.db.all<MessageRow>(
    `${SELECT_MESSAGE} WHERE m.${states}
       AND m.id IN (SELECT message_id FROM message_items WHERE ticket_id = ? AND ${kind} AND is_obsolete = 0)`,
    ticketId,
  )
  return messages.some((message) => message.receiving_id === receiver)
}

/** Tells the orchestrator chat that the user or its start time put the ticket into Todo. */
export function addTicketItem(app: App, ticket: AnnouncedTicket): void {
  if (isTold(app, ticket.id, IS_ANNOUNCEMENT, IS_LIVE)) return
  const last = lastReceiver(app, ticket)
  const isMoved = last !== undefined && last.areaId !== receiverOfTicket(app, ticket.id)
  addItem(app, ticket.id, { sends: sendsOfStart(app, ticket.id), isMoved })
}

/** The ticket became urgent. Only the user causes a message, and only one that says something new. */
export function tellUrgent(app: App, actor: Actor, ticket: TicketRow): void {
  const waiting = app.db.get<Pick<MessageRow, 'id' | 'news'>>(
    `SELECT messages.id, news FROM message_items JOIN messages ON messages.id = message_id
     WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT} AND state = 'pending' AND first_attempt_at IS NULL`,
    ticket.id,
  )
  if (waiting?.news === 'tickets') {
    // The chat still hears of it if the ticket is claimed before the send.
    if (actor.type === 'human') insertItem(app, waiting.id, ticket.id, { isChange: true })
    return extendQuietTime(app, waiting.id)
  }
  if (waiting) {
    extendQuietTime(app, waiting.id)
    // A repeat can still become needless, and then the chat has to hear of the change in another message.
    if (sendsOfStart(app, ticket.id) === 0) return
  }
  if (actor.type !== 'human' || !isInWork(ticket)) return
  // A repeat that waits is older, so it goes first, and then its text makes the change needless.
  if (!isTold(app, ticket.id, 'is_change = 1', "state IN ('pending', 'sending')")) addItem(app, ticket.id, { isChange: true })
}

function isInWork({ status, archived_at: archivedAt }: TicketRow): boolean {
  return (status === 'todo' || status === 'in_progress') && archivedAt === null
}

/** The user first has to decide about the last message, or its send still runs. */
export function isArrivalUnknown(app: App, ticketId: number): boolean {
  const item = app.db.get(
    `SELECT 1 FROM message_items JOIN messages ON messages.id = message_id
     WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT} AND is_obsolete = 0 AND state IN ('sending', 'uncertain')`,
    ticketId,
  )
  return item !== undefined
}

type AnnouncedTicket = Pick<TicketRow, 'id' | 'status_changed_at'>

const HAS_PERHAPS_ARRIVED = "state IN ('sending', 'sent', 'uncertain')"

/**
 * The newest message with an attempt that has the ticket as one in Todo since its last move, with its receiver. By
 * default only one that told it, or perhaps told it.
 */
function lastReceiver(
  app: App,
  ticket: AnnouncedTicket,
  states = HAS_PERHAPS_ARRIVED,
): { messageId: number; areaId: number | null } | undefined {
  return app.db.get(
    `SELECT messages.id AS messageId, receiver_sub_project_id AS areaId
     FROM message_items JOIN messages ON messages.id = message_id
     WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT} AND ${states} AND attempt_at >= ?
     ORDER BY messages.id DESC LIMIT 1`,
    ticket.id,
    ticket.status_changed_at,
  )
}

/**
 * The receiver of now has a message, or perhaps has one, that the ticket is in Todo since its last move. Then the
 * ticket follows this message again, also if another area had it in the meantime.
 */
export function wasAnnounced(app: App, ticket: AnnouncedTicket): boolean {
  const last = lastReceiver(app, ticket)
  if (last === undefined || last.areaId !== receiverOfTicket(app, ticket.id)) return false
  const returned = app.db.run(
    `UPDATE message_items SET is_obsolete = 0 WHERE message_id = ? AND ticket_id = ? AND ${IS_ANNOUNCEMENT} AND is_obsolete = 1`,
    last.messageId,
    ticket.id,
  )
  if (returned > 0 && messageById(app, last.messageId)!.state === 'uncertain') notifyUser(app, last.messageId)
  followMessages(app, ticket.id, ticket.status_changed_at)
  return true
}

export function addCommentItem(app: App, ticketId: number, commentId: number): void {
  addItem(app, ticketId, { commentId })
}

interface NewItem {
  commentId?: number
  /** Only for a started ticket. */
  sends?: number | undefined
  isChange?: boolean
  /** The receiver changed, so the message is not necessary if the new one has the ticket already. */
  isMoved?: boolean
}

/** Returns the message. */
function addItem(app: App, ticketId: number, item: NewItem): number {
  const { sends } = item
  const area = areaOfTicket(app, ticketId)
  const after = item.commentId === undefined ? lastAnnouncement(app, ticketId) : 0
  const open = sends === undefined ? openMessage(app, area, 'tickets', after) : openStartMessage(app, area, sends, after)
  const messageId = open ?? insertMessage(app, 'board', area, null, sends === undefined ? 'tickets' : 'starts')
  insertItem(app, messageId, ticketId, item)
  extendQuietTime(app, messageId)
  return messageId
}

function insertItem(app: App, messageId: number, ticketId: number, { commentId, isChange, isMoved }: NewItem): void {
  app.db.run(
    'INSERT INTO message_items (message_id, ticket_id, comment_id, is_change, is_moved) VALUES (?, ?, ?, ?, ?)',
    messageId,
    ticketId,
    commentId ?? null,
    isChange ? 1 : 0,
    isMoved ? 1 : 0,
  )
}

/**
 * The message of the last announcement, or 0, also of one that nobody wants any more. All later news about the ticket
 * itself goes into a newer message, because the delivery and the next start of the ticket read the newest one.
 */
function lastAnnouncement(app: App, ticketId: number): number {
  return app.db.get<{ id: number }>(
    `SELECT COALESCE(MAX(message_id), 0) AS id FROM message_items WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT}`,
    ticketId,
  )!.id
}

/** The chat, or a dispatcher that handed over, tells the present dispatcher something. It is due at once. */
export function addNote(app: App, area: AreaId, body: string, isFromDispatcher: boolean): void {
  const id = insertMessage(app, 'board', area, null, 'notes')
  app.db.run('UPDATE messages SET body = ?, from_dispatcher = ? WHERE id = ?', body, Number(isFromDispatcher), id)
}

/** A send to this thread runs, or it is not clear yet whether it arrived. */
export function isSendingTo(app: App, threadId: string): boolean {
  return app.db.get("SELECT 1 FROM messages WHERE state = 'sending' AND thread_id = ?", threadId) !== undefined
}

/** The newest notes of the chat of an area, oldest first. */
export function lastNotes(app: App, area: AreaId, count: number): DispatcherNote[] {
  return app.db
    .all<{ body: string; created_at: string; state: DeliveryState; attempt_at: string | null }>(
      `SELECT body, created_at, state, attempt_at FROM messages
       WHERE project_id = ? AND sub_project_id IS ? AND news = 'notes' AND from_dispatcher = 0 ORDER BY id DESC LIMIT ?`,
      area.projectId,
      area.subProjectId,
      count,
    )
    .reverse()
    .map((note) => ({
      body: note.body,
      createdAt: note.created_at,
      state: note.state,
      arrivedAt: note.state === 'sent' ? note.attempt_at : null,
    }))
}

export function addQuestionRequest(app: App, area: AreaId, chat: string): number {
  const waiting = app.db.get<{ id: number }>(
    `SELECT m.id FROM messages m JOIN questions q ON q.dialog_message_id = m.id
     WHERE m.news = 'questions' AND m.state = 'pending' AND m.first_attempt_at IS NULL
       AND q.status = 'open' AND q.dialog_thread_id = ? LIMIT 1`,
    chat,
  )
  const id = waiting?.id ?? insertMessage(app, 'board', area, null, 'questions')
  extendQuietTime(app, id)
  app.db.changed('projects')
  return id
}

export function cancelQuestionRequest(app: App, id: number | null): void {
  if (id === null || app.db.get("SELECT 1 FROM questions WHERE dialog_message_id = ? AND status = 'open'", id)) return
  cancelPendingRequest(app, id)
}

function cancelPendingRequest(app: App, id: number | null): void {
  if (id === null || !app.db.get("SELECT 1 FROM messages WHERE id = ? AND news = 'questions' AND state = 'pending'", id)) return
  cancelMessage(app, id)
  app.db.changed('projects')
}

/** Each new send asks about all questions that still wait in this chat. */
function takeQuestions(app: App, id: number, chat: string): void {
  const open = "status = 'open' AND blocking = 1 AND dialog_thread_id = ?"
  const previous = app.db.all<{ id: number }>(
    `SELECT DISTINCT dialog_message_id AS id FROM questions WHERE ${open} AND dialog_message_id <> ?`,
    chat, id,
  )
  app.db.run(`UPDATE questions SET dialog_message_id = ? WHERE ${open}`, id, chat)
  for (const old of previous) cancelQuestionRequest(app, old.id)
}

/** Sign-in messages are due at once. The change event wakes the outbox after the transaction. */
export function addSignInRequest(app: App, area: AreaId): number {
  const id = insertMessage(app, 'board', area, null, 'sign_in')
  app.db.changed('projects')
  return id
}

export function cancelSignInRequest(app: App, id: number | null): void {
  if (id === null || !app.db.get("SELECT 1 FROM messages WHERE id = ? AND news = 'sign_in' AND state = 'pending'", id)) return
  cancelMessage(app, id)
  app.db.changed('projects')
}

export function addSignInDone(app: App, name: string, waiters: Waiter[], callerId: string | null): number {
  let told = 0
  for (const waiter of waiters) {
    const area = { projectId: waiter.project_id, subProjectId: null }
    const id = insertMessage(app, 'board', area, null, 'sign_in_done')
    app.db.run('UPDATE messages SET waiter_id = ?, body = ? WHERE id = ?', waiter.thread_id, name, id)
    if (callerId !== null && messageById(app, id)!.target === callerId) cancelMessage(app, id)
    else told++
  }
  if (told > 0) app.db.changed('projects')
  return told
}

/** Asks the orchestrator chat for a new dispatcher. Only the user orders it. In the transaction of the caller. */
export function addLoss(app: App, area: AreaId, dispatcherId: string): void {
  const id = insertMessage(app, 'board', area, null, 'loss')
  app.db.run('UPDATE dispatchers SET alert_id = ? WHERE thread_id = ?', id, dispatcherId)
}

/**
 * Starts the dispatcher again, with a command before that if its context must be empty. Both are due at once, and all
 * other messages to this thread wait for them. In the transaction of the caller. The new wake replaces the last one, and
 * with it the time that shows whether a turn completed since then. So the count changes only here and in refreshWakes.
 */
export function addWake(app: App, area: AreaId, dispatcherId: string, reason: WakeReason, command: RenewalCommand | null): void {
  if (!refreshWakes(app, currentDispatcher(app, dispatcherId)!)) throw new AppError('unavailable', UNREADABLE_THREADS)
  if (reason === 'failed') countWake(app, dispatcherId)
  const insert = (news: 'clear' | 'wake', body: string) => {
    const id = insertMessage(app, 'board', area, null, news)
    app.db.run('UPDATE messages SET body = ? WHERE id = ?', body, id)
    return id
  }
  if (command !== null) insert('clear', command)
  app.db.run('UPDATE dispatchers SET wake_id = ? WHERE thread_id = ?', insert('wake', reason), dispatcherId)
  // The change event also wakes the outbox.
  reportReceivers(app)
}

function isWake({ news }: MessageRow): boolean {
  return news === 'clear' || news === 'wake'
}

type OpenWake = Pick<MessageRow, 'id' | 'waits_for_input' | 'error'>

/** The open wake of each dispatcher that was read already. One for each list, so that the list reads each only once. */
export type OpenWakes = Map<string, OpenWake | undefined>

/**
 * The open message of addWake that this dispatcher gets next. A message that can go to a dispatcher shows that no chat of
 * its area holds back the others, so they go to it too.
 */
function openWake(app: App, dispatcherId: string, wakes: OpenWakes): OpenWake | undefined {
  if (!wakes.has(dispatcherId)) wakes.set(dispatcherId, app.db.get<OpenWake>(WAKE_QUERIES.openWake, dispatcherId))
  return wakes.get(dispatcherId)
}

/** Each one uses an index, because the table keeps all old messages. */
export const WAKE_QUERIES = {
  openWake: `SELECT m.id, m.waits_for_input, m.error FROM dispatchers d CROSS JOIN messages m
       ON m.project_id = d.project_id AND m.sub_project_id IS d.sub_project_id
     WHERE d.thread_id = ? AND m.state IN ('pending', 'sending') AND (m.state = 'pending' OR m.thread_id = d.thread_id)
       AND m.news IN ('clear', 'wake') ORDER BY m.id LIMIT 1`,
  openRenewal: `SELECT 1 FROM messages WHERE project_id = ? AND sub_project_id IS ? AND state IN ('pending', 'sending')
       AND (news = 'clear' OR (news = 'wake' AND body <> 'failed')) AND (state = 'pending' OR thread_id = ?)`,
  lastRenewal: `SELECT MAX(attempt_at) AS at FROM messages
     WHERE thread_id = ? AND news = 'wake' AND state = 'sent' AND body IN ('renewed', 'no_successor')`,
}

/** A renewal of the present dispatcher of the area did not go out yet, or it is not clear yet whether it arrived. */
export function hasOpenRenewal(app: App, { projectId, subProjectId }: AreaId, dispatcherId: string): boolean {
  return app.db.get(WAKE_QUERIES.openRenewal, projectId, subProjectId, dispatcherId) !== undefined
}

/** When the board last renewed this dispatcher, also one without a command for that. Null if it never did. */
function lastRenewal(app: App, threadId: string): string | null {
  return app.db.get<{ at: string | null }>(WAKE_QUERIES.lastRenewal, threadId)!.at
}

/** Wait for the last switch. Whether agents are busy matters only at delivery. */
export function addTokenSaverNews(app: App, areas: AreaId[]): void {
  const due = new Date(Date.now() + app.config.timing.quietMs).toISOString()
  for (const area of areas) {
    const waiting = app.db.all<{ id: number }>(
      `SELECT id FROM messages WHERE project_id = ? AND sub_project_id IS ? AND news = 'token_saver'
         AND state = 'pending' AND first_attempt_at IS NULL`,
      area.projectId, area.subProjectId,
    )
    for (const { id } of waiting) cancelMessage(app, id)
    insertMessage(app, 'board', area, null, 'token_saver', due)
  }
}

/** Tells the main orchestrator of a new sub-project. No screen shows it, so it can wait long. */
export function addSubProjectNews(app: App, area: AreaId): void {
  insertMessage(app, 'board', area, null, 'sub_project')
}

/** Tells the chat what its sub-project is responsible for. The text is made at the send, so one that waits is enough. */
export function addRole(app: App, { projectId, subProjectId }: AreaId): void {
  const isWaiting = app.db.get(
    "SELECT 1 FROM messages WHERE sub_project_id = ? AND news = 'role' AND state = 'pending' AND first_attempt_at IS NULL",
    subProjectId,
  )
  if (!isWaiting) insertMessage(app, 'board', { projectId, subProjectId }, null, 'role')
}

/** The area gets another chat, or none. */
export function cancelRole(app: App, { subProjectId }: AreaId): void {
  const waiting = app.db.all<{ id: number }>(
    "SELECT id FROM messages WHERE sub_project_id = ? AND news = 'role' AND state = 'pending'",
    subProjectId,
  )
  for (const { id } of waiting) cancelMessage(app, id)
}

/** The sub-project gets deleted, so its reports and requests for a dialog are no longer necessary. */
export function cancelReports(app: App, { projectId, subProjectId }: AreaId): void {
  const waiting = app.db.all<MessageRow>(
    `${SELECT_MESSAGE} WHERE m.project_id = ? AND m.sub_project_id IS ? AND m.state = 'pending'
       AND m.news IN ('stalls', 'token_saver', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake', 'sign_in', 'questions')`,
    projectId,
    subProjectId,
  )
  for (const message of waiting) cancelReport(app, message)
}

/** Tells the orchestrator chat that an agent stalled. */
export function addStall(app: App, area: AreaId, stall: Omit<StallRow, 'id' | 'message_id'>): void {
  const messageId = openMessage(app, area, 'stalls', 0) ?? insertMessage(app, 'board', area, null, 'stalls')
  app.db.run(
    `INSERT INTO agent_stalls (message_id, thread_id, run_id, chat_id, title, parent_title, kind, since, created_at)
     VALUES (:message_id, :thread_id, :run_id, :chat_id, :title, :parent_title, :kind, :since, :created_at)`,
    { ...stall, message_id: messageId, created_at: now() },
  )
  extendQuietTime(app, messageId)
}

/**
 * The chat was registered for the area. A stall that still waits for it in another part of the project would wait for
 * ever, and its row would hide the same stall here.
 */
export function cancelStallsElsewhere(app: App, { projectId, subProjectId }: AreaId, chatId: string): void {
  const waiting = app.db.all<{ id: number }>(
    `SELECT id FROM messages WHERE project_id = ? AND sub_project_id IS NOT ? AND news = 'stalls' AND state = 'pending'
       AND first_attempt_at IS NULL AND id IN (SELECT message_id FROM agent_stalls WHERE chat_id = ?)`,
    projectId,
    subProjectId,
    chatId,
  )
  for (const { id } of waiting) cancelStallMessage(app, id)
}

/** The newest message that has never been sent and has space for one more item. */
function openMessage(app: App, area: AreaId, news: 'tickets' | 'stalls', after: number): number | undefined {
  const items = news === 'stalls' ? 'agent_stalls' : 'message_items'
  return app.db.get<{ id: number }>(
    `SELECT id FROM messages
     WHERE project_id = ? AND sub_project_id IS ? AND id > ? AND news = ? AND state = 'pending'
       AND first_attempt_at IS NULL AND (SELECT COUNT(*) FROM ${items} WHERE message_id = messages.id) < ?
     ORDER BY id DESC LIMIT 1`,
    area.projectId,
    area.subProjectId,
    after,
    news,
    MAX_ITEMS,
  )?.id
}

/**
 * Tickets with a different number of sends never share a message, because a repeat can wait long, and only
 * the last send can fail for good.
 */
function openStartMessage(app: App, area: AreaId, sends: number, after: number): number | undefined {
  return app.db.get<{ id: number }>(
    `SELECT id FROM messages
     WHERE project_id = :project AND sub_project_id IS :area AND id > :after AND news = 'starts' AND state = 'pending'
       AND first_attempt_at IS NULL
       AND (SELECT COUNT(*) FROM message_items WHERE message_id = messages.id) < :max
       AND NOT EXISTS (SELECT 1 FROM message_items JOIN starts USING (ticket_id)
         WHERE message_id = messages.id AND sends <> :sends)
     ORDER BY id DESC LIMIT 1`,
    { project: area.projectId, area: area.subProjectId, after, sends, max: MAX_ITEMS },
  )?.id
}

/** An urgent message has none. A backoff and the wait for an open T3 request stay as they are. */
function extendQuietTime(app: App, messageId: number): void {
  const message = messageById(app, messageId)!
  if (message.failures > 0 || message.waits_for_input) return
  const { quietMs, quietMaxMs } = app.config.timing
  const quietEnd = Math.min(Date.now() + quietMs, Date.parse(message.created_at) + quietMaxMs)
  const dueAt = message.is_urgent ? Date.now() : quietEnd
  app.db.run('UPDATE messages SET next_try_at = ? WHERE id = ?', new Date(dueAt).toISOString(), messageId)
}

export function addAnswerMessage(app: App, projectId: string, questionNumber: number): number {
  // The area of the thread that asked can change until the send, so no column has it.
  return insertMessage(app, 'answer', { projectId, subProjectId: null }, questionNumber, null)
}

/** The chat has the answer already, unless another thread gets it now. */
export function dropOwnAnswer(app: App, id: number, threadId: string): boolean {
  if (messageById(app, id)?.target !== threadId) return false
  return app.db.run("DELETE FROM messages WHERE id = ? AND kind = 'answer'", id) > 0
}

function insertMessage(
  app: App,
  kind: MessageRow['kind'],
  { projectId, subProjectId }: AreaId,
  questionNumber: number | null,
  news: News | null,
  due?: string,
): number {
  const time = now()
  return app.db.insert(
    `INSERT INTO messages (kind, project_id, sub_project_id, question_number, news, ref, state, next_try_at, created_at,
       updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    kind,
    projectId,
    subProjectId,
    questionNumber,
    news,
    newReference(),
    due ?? time,
    time,
    time,
  )
}

/** The ticket left its column or the board, or is not urgent any more. A message that T3 Code perhaps has keeps its items. */
export function dropTicketItem(app: App, ticketId: number): void {
  for (const { id, state } of messagesOfTicket(app, ticketId)) {
    if (state === 'pending' || state === 'failed') dropStaleItems(app, id)
  }
}

/** Before the delete of a ticket. The cascade would also delete the notification of the other items. */
export function removeTicketItems(app: App, ticketId: number): void {
  const messages = messagesOfTicket(app, ticketId)
  app.db.run('DELETE FROM message_items WHERE ticket_id = ?', ticketId)
  for (const { id, state } of messages) {
    if (state === 'pending' || state === 'failed') dropStaleItems(app, id)
    else followRemainingItems(app, id)
  }
}

function messagesOfTicket(app: App, ticketId: number): Pick<MessageRow, 'id' | 'state'>[] {
  return app.db.all<Pick<MessageRow, 'id' | 'state'>>(
    'SELECT id, state FROM messages WHERE id IN (SELECT message_id FROM message_items WHERE ticket_id = ?)',
    ticketId,
  )
}

function followRemainingItems(app: App, messageId: number): void {
  const items = itemsOf(app, messageId).filter((item) => !item.is_followed)
  const subject = subjectOf(items)
  if (subject) moveDeliveryNotifications(app, messageId, subject, items.filter(isNews))
}

/** A comment is news also on an archived ticket. */
function isNews(item: ItemRow): boolean {
  return item.comment_id !== null || (item.archived_at === null && !item.is_obsolete)
}

/** The item that a notification about the message names. */
function subjectOf(items: ItemRow[]): ItemRow | undefined {
  return items.find(isNews) ?? items[0]
}

/** Only archived tickets are left, or ones that another area has now. */
function hasNoNews(app: App, messageId: number): boolean {
  const items = itemsOf(app, messageId)
  return items.length > 0 && !items.some(isNews)
}

/**
 * Which tickets still need a message. A ticket that left Todo, that a thread
 * claimed or that is archived is not. But an attempted message can arrive late. It keeps an archived
 * ticket until the worker has looked for the arrival, so that a restore does not announce the ticket
 * again. That a ticket became urgent is worth a message while it is urgent and in Todo or In progress.
 * A ticket message without items is cancelled.
 */
export function dropStaleItems(app: App, messageId: number, arrivalChecked = false): void {
  const stale = app.db.all<{ ticket_id: number }>(
    `DELETE FROM message_items WHERE message_id = :message AND comment_id IS NULL
       AND ticket_id IN (SELECT id FROM tickets WHERE CASE WHEN is_change
         THEN priority <> 'urgent' OR status NOT IN ('todo', 'in_progress') OR archived_at IS NOT NULL
         ELSE status <> 'todo' OR thread_id IS NOT NULL OR (archived_at IS NOT NULL
           AND (:checked OR (SELECT first_attempt_at FROM messages WHERE id = :message) IS NULL)) END)
     RETURNING ticket_id`,
    { message: messageId, checked: Number(arrivalChecked) },
  )
  // These tickets lose their delivery, and a later report of the message does not have them any more.
  for (const { ticket_id: id } of stale) reportTicket(app, ticketById(app, id)!)
  followRemainingItems(app, messageId)
  const cancelled = app.db.run(
    `UPDATE messages SET state = 'cancelled', error = NULL, waits_for_input = 0, updated_at = ?
     WHERE id = ? AND news IN ('tickets', 'starts')
       AND NOT EXISTS (SELECT 1 FROM message_items WHERE message_id = messages.id)`,
    now(),
    messageId,
  )
  if (cancelled > 0) endDeliveryNotifications(app, messageId)
  else if (hasNoNews(app, messageId)) {
    releaseDeliveryNotifications(app, messageId)
    // After a restore the count to the next notification starts again.
    app.db.run('UPDATE messages SET failures = 0 WHERE id = ?', messageId)
  }
}

/**
 * The receiver of this message just read that these tickets are urgent, so no other message has to tell it. That is
 * not true for the area that got a ticket in the meantime.
 */
function dropToldChanges(app: App, message: MessageRow, ticketIds: number[]): void {
  const known = ticketIds.filter((id) => receiverOfTicket(app, id) === message.receiver_sub_project_id)
  const waiting = app.db.all<MessageRow>(
    `${SELECT_MESSAGE} WHERE m.state IN ('pending', 'failed') AND m.id IN (SELECT message_id FROM message_items
       WHERE is_change = 1 AND ticket_id IN (SELECT value FROM json_each(?)))`,
    JSON.stringify(known),
  )
  for (const { id } of waiting.filter((other) => other.receiving_id === message.receiver_sub_project_id)) {
    const told = app.db.all<{ ticket_id: number }>(
      `DELETE FROM message_items WHERE message_id = ? AND is_change = 1 AND ticket_id IN (SELECT value FROM json_each(?))
       RETURNING ticket_id`,
      id,
      JSON.stringify(known),
    )
    for (const { ticket_id: ticketId } of told) reportTicket(app, ticketById(app, ticketId)!)
    dropStaleItems(app, id)
  }
}

/**
 * The last look at the turns that got the messages before. Tickets that need no message any more leave this one.
 * Returns whether all others can go out now.
 */
function checkTurns(app: App, message: MessageRow): boolean {
  let isReady = true
  for (const start of startsOfMessage(app, message.id)) {
    const step = stepNow(app, start)
    applyStep(app, start.ticket_id, step)
    if (step === 'wait') isReady = false
  }
  const ended = app.db.all<{ ticket_id: number }>(
    `DELETE FROM message_items WHERE message_id = :message
       AND ticket_id IN (SELECT ticket_id FROM starts WHERE decided = 1 AND last_message_id < :message) RETURNING ticket_id`,
    { message: message.id },
  )
  for (const { ticket_id: id } of ended) reportTicket(app, ticketById(app, id)!)
  dropStaleItems(app, message.id)
  return isReady
}

function stepNow(app: App, start: StartRow): Step {
  const facts = factsOf(app, start)
  if (!facts) return 'send'
  const step = stepBeforeRepeat(facts, new Date())
  // Another turn of the chat holds back a send, but not a decision.
  return step === 'send' && app.t3db.hasActiveTurn(facts.threadId) !== false ? 'wait' : step
}

/**
 * A ticket that was archived and restored since the last send is an ordinary one. Its message did not
 * arrive, so it moves to an ordinary message, except if an earlier one told the chat of the ticket. The caller
 * has looked for the arrival and dropped stale items.
 */
function moveRestoredTickets(app: App, message: MessageRow): void {
  if (message.news !== 'starts') return
  const restored = app.db.all<{ ticket_id: number }>(
    `DELETE FROM message_items WHERE message_id = ? AND ticket_id NOT IN (SELECT ticket_id FROM starts)
     RETURNING ticket_id`,
    message.id,
  )
  for (const { ticket_id: id } of restored) {
    const ticket = ticketById(app, id)!
    if (!wasAnnounced(app, ticket)) addTicketItem(app, ticket)
    reportTicket(app, ticket)
  }
}

/** The user ordered one more send, and it did not begin yet. */
function isRetryOfUser(message: MessageRow): boolean {
  return message.retries > 0 && message.attempts === 0
}

/**
 * Drops the started tickets that need no message any more. Returns whether a message with others waits for its first or
 * next send to the main orchestrator chat. If the user settled the chat of its sub-project, it waits for that one too.
 */
export function refreshWaitingStarts(app: App, projectId: string): boolean {
  return app.db.tx(() => {
    const messages = app.db.all<MessageRow>(
      `${SELECT_MESSAGE} WHERE m.project_id = ? AND m.news = 'starts' AND m.state = 'pending'`,
      projectId,
    )
    const waiting = messages.filter((message) => {
      const isReady = checkTurns(app, message) || isRetryOfUser(message)
      const needsMainChat = message.receiving_id === null && message.own_state !== 'settled'
      const isOpen = messageById(app, message.id)!.state === 'pending' && startsOfMessage(app, message.id).length > 0
      return isReady && needsMainChat && isOpen
    })
    return waiting.length > 0
  })
}

/** The only reader of the states for the worker. A chat that is back gets the messages that waited, and it is due at once. */
export function refreshChats(app: App): void {
  app.db.tx(() => {
    const areas = areasWithChat(app)
    const changed = saveChatStates(app, [...new Set(areas.map(({ chat }) => chat))])
    if (changed.length > 0) {
      const projects = areas.filter(({ chat }) => changed.includes(chat)).map(({ projectId }) => projectId)
      for (const id of new Set(projects)) makeBoardMessagesDue(app, id)
      reportReceivers(app)
    }
    checkDialogs(app)
  })
}

/** In the transaction that checks or replaces the chats. Keep the waiters for a late answer. */
export function checkDialogs(app: App): void {
  const time = Date.now()
  for (const row of openSignIns(app)) {
    const chat = row.dialog_thread_id
    const lost = !canAsk(app, row)
    if (lost) {
      cancelSignInRequest(app, row.message_id)
      app.db.run(
        `UPDATE sign_ins SET dialog_thread_id = '', is_chat = 0, message_id = NULL,
           is_told = CASE WHEN question_number IS NULL THEN 0 ELSE is_told END WHERE name = ?`,
        row.name,
      )
    }
    const request = { chat, subject: `Sign in to ${row.name}`, messageId: row.message_id, askedAt: row.asked_at }
    const told = lost ? row.question_number !== null : row.is_told
    if (!told && (lost || !row.is_chat || needsUser(app, request, time))) askForSignIn(app, row)
    if (time - Date.parse(row.asked_at) >= app.config.timing.signInMs) {
      app.db.run('UPDATE sign_ins SET is_open = 0 WHERE name = ?', row.name)
      cancelSignInRequest(app, row.message_id)
    }
  }

  const open = app.db.all<QuestionRow>(
    "SELECT * FROM questions WHERE status = 'open' AND blocking = 1 AND dialog_thread_id IS NOT NULL",
  )
  for (const row of open) {
    const chat = row.dialog_thread_id!
    const request = { chat, subject: `Q-${row.number}`, messageId: row.dialog_message_id, askedAt: row.created_at }
    const lost = !isWorkingChat(app, chat)
    if (lost) cancelPendingRequest(app, row.dialog_message_id)
    if (!row.is_told && (lost || needsUser(app, request, time))) tellQuestion(app, row.number)
  }
}

/**
 * A new receiver, or a dispatcher that is back, gets the waiting messages without a further wait. For all parts of the
 * project, because a change in one of them can give the messages of another one a new receiver.
 */
export function makeBoardMessagesDue(app: App, projectId: string): void {
  app.db.run(
    `UPDATE messages SET next_try_at = :time, waits_for_input = 0, updated_at = :time
     WHERE kind = 'board' AND project_id = :project AND state = 'pending'
       AND (news IS NOT 'token_saver' OR first_attempt_at IS NOT NULL)`,
    { time: now(), project: projectId },
  )
}

/*
 * A ticket that changes its area, or whose area changes its receiver. The transaction of the change decides what each
 * receiver still has to hear. A message with an attempt has perhaps arrived. So its items stay until the worker knows
 * it, with a mark if nobody wants them any more.
 */

const HAD_ATTEMPT = `(SELECT id FROM messages WHERE first_attempt_at IS NOT NULL AND ${IS_LIVE})`
const HAD_NO_ATTEMPT = "(SELECT id FROM messages WHERE state = 'pending' AND first_attempt_at IS NULL)"

/** What a message still had to say about the ticket itself. */
interface TakenItems {
  announcement: Pick<ItemRow, 'is_moved'> | undefined
  isChange: boolean
}

/** The area of the ticket changed. The receiver is the one before the change. In the transaction of the caller. */
export function tellNewArea(app: App, actor: Actor, ticketId: number, before: number | null): void {
  moveComments(app, ticketId)
  const { announcement, isChange } = takeWaitingItems(app, ticketId)
  const after = receiverOfTicket(app, ticketId)
  if (after === before) {
    // The messages with an attempt go to the same receiver.
    if (announcement) announce(app, ticketId, announcement.is_moved === 1, isChange)
    else if (isChange) addItem(app, ticketId, { isChange })
    return
  }
  const hadChange = dropAttempted(app, ticketId) || isChange
  if (isReceiver(app, actor, ticketId)) return decideStart(app, ticketId)
  tellReceiver(app, ticketId, hadChange)
}

/**
 * The area got a chat. It hears of its free tickets in Todo, except of those whose last message went to this area. Another
 * area can have got that message, or perhaps did, and a ticket that the main orchestrator put into Todo itself had
 * none. In the transaction of the caller.
 */
export function tellArea(app: App, { projectId, subProjectId }: AreaId): void {
  const tickets = app.db.all<AnnouncedTicket>(
    `SELECT t.id, t.status_changed_at FROM tickets t LEFT JOIN tickets parent ON parent.id = t.parent_id
     WHERE t.project_id = ? AND COALESCE(t.sub_project_id, parent.sub_project_id) IS ?
       AND t.status = 'todo' AND t.thread_id IS NULL AND t.archived_at IS NULL ORDER BY t.id`,
    projectId,
    subProjectId,
  )
  for (const ticket of tickets) {
    const last = lastReceiver(app, ticket, "state <> 'cancelled'")
    if (last?.areaId === subProjectId) continue
    const { isChange } = takeWaitingItems(app, ticket.id)
    tellReceiver(app, ticket.id, dropAttempted(app, ticket.id) || isChange)
  }
}

/** The actor is the chat or the dispatcher that gets the messages about the ticket now. */
export function isReceiver(app: App, actor: Actor, ticketId: number): boolean {
  if (actor.type !== 'agent' || actor.threadId === null) return false
  const { chat, dispatcher } = areaOf(app, areaOfTicket(app, ticketId).projectId, receiverOfTicket(app, ticketId))
  return actor.threadId === chat || actor.threadId === dispatcher
}

/** The comments that no attempt had. */
function moveComments(app: App, ticketId: number): void {
  const items = app.db.all<{ id: number; message_id: number }>(
    `SELECT id, message_id FROM message_items
     WHERE ticket_id = ? AND comment_id IS NOT NULL AND message_id IN ${HAD_NO_ATTEMPT} ORDER BY id`,
    ticketId,
  )
  for (const { id } of items) moveComment(app, ticketId, id)
  for (const id of new Set(items.map((item) => item.message_id))) dropStaleItems(app, id)
}

function moveComment(app: App, ticketId: number, itemId: number): void {
  const area = areaOfTicket(app, ticketId)
  const messageId = openMessage(app, area, 'tickets', 0) ?? insertMessage(app, 'board', area, null, 'tickets')
  app.db.run('UPDATE message_items SET message_id = ? WHERE id = ?', messageId, itemId)
  extendQuietTime(app, messageId)
}

/** Deletes what no attempt had about the ticket itself. */
function takeWaitingItems(app: App, ticketId: number): TakenItems {
  const items = app.db.all<{ message_id: number; is_change: number; is_moved: number }>(
    `DELETE FROM message_items WHERE ticket_id = ? AND comment_id IS NULL AND message_id IN ${HAD_NO_ATTEMPT}
     RETURNING message_id, is_change, is_moved`,
    ticketId,
  )
  for (const id of new Set(items.map((item) => item.message_id))) dropStaleItems(app, id)
  return { announcement: items.find((item) => !item.is_change), isChange: items.some((item) => item.is_change) }
}

/** Nobody wants these items any more, but it is not known yet whether they arrived. Returns whether one was a change. */
function dropAttempted(app: App, ticketId: number): boolean {
  const items = app.db.all<{ message_id: number; is_change: number }>(
    `UPDATE message_items SET is_obsolete = 1
     WHERE ticket_id = ? AND comment_id IS NULL AND is_obsolete = 0 AND message_id IN ${HAD_ATTEMPT}
     RETURNING message_id, is_change`,
    ticketId,
  )
  for (const id of new Set(items.map((item) => item.message_id))) {
    followRemainingItems(app, id)
    // It can come back, if the ticket does.
    if (hasNoNews(app, id)) releaseDeliveryNotifications(app, id)
  }
  return items.some((item) => item.is_change)
}

/** Tells the receiver of now about a free ticket in Todo, and that an urgent one is urgent if this was not told yet. */
function tellReceiver(app: App, ticketId: number, hadChange: boolean): void {
  const ticket = ticketById(app, ticketId)!
  const isFree = ticket.status === 'todo' && ticket.thread_id === null && ticket.archived_at === null
  const isChange =
    hadChange &&
    ticket.priority === 'urgent' &&
    isInWork(ticket) &&
    !isTold(app, ticketId, 'is_change = 1', "state IN ('pending', 'sending')")
  if (isFree && !isTold(app, ticketId, IS_ANNOUNCEMENT, IS_LIVE)) {
    resetStart(app, ticketId)
    announce(app, ticketId, true, isChange)
  } else if (isChange) addItem(app, ticketId, { isChange })
  reportTicket(app, ticket)
}

/** The change is in the same message, as in tellUrgent. One about a start has no changes. */
function announce(app: App, ticketId: number, isMoved: boolean, isChange: boolean): void {
  const sends = sendsOfStart(app, ticketId)
  const messageId = addItem(app, ticketId, { sends, isMoved })
  if (!isChange) return
  if (sends === undefined) insertItem(app, messageId, ticketId, { isChange })
  else addItem(app, ticketId, { isChange })
}

/** The items that nobody wants any more, and the ones of tickets whose area has another receiver than the message. */
function misplacedItems(app: App, message: MessageRow): ItemRow[] {
  if (message.news !== 'tickets' && message.news !== 'starts') return []
  return itemsOf(app, message.id).filter(
    (item) => item.is_obsolete || receiverOfTicket(app, item.ticket_id) !== message.receiving_id,
  )
}

/** The messages with an attempt that have such an item. The worker looks for their arrival, whatever they wait for. */
function misplacedMessages(app: App): MessageRow[] {
  const isCandidate = `first_attempt_at IS NOT NULL AND EXISTS (
       SELECT 1 FROM message_items i JOIN tickets t ON t.id = i.ticket_id LEFT JOIN tickets parent ON parent.id = t.parent_id
       WHERE i.message_id = m.id
         AND (i.is_obsolete = 1 OR COALESCE(t.sub_project_id, parent.sub_project_id) IS NOT m.sub_project_id))`
  // Each part has the exact condition of an index, so that the look does not read all old messages. An ORDER BY would
  // make SQLite read the table in its own order.
  const candidates = app.db.all<{ id: number }>(
    `SELECT id FROM messages m WHERE state IN ('pending', 'sending') AND state <> 'sending' AND ${isCandidate}
     UNION ALL SELECT id FROM messages m WHERE state = 'failed' AND ${isCandidate}`,
  )
  return candidates
    .sort((a, b) => a.id - b.id)
    .map(({ id }) => messageById(app, id)!)
    .filter((message) => misplacedItems(app, message).length > 0)
}

/**
 * The message did not arrive, so its misplaced items leave it, and the receiver of now gets those that somebody still
 * wants. The caller has looked for the arrival.
 */
function leaveMisplaced(app: App, id: number): void {
  const message = messageById(app, id)
  const items = message ? misplacedItems(app, message) : []
  if (items.length === 0) return
  const wanted = items.filter((item) => !item.is_obsolete)
  for (const item of wanted) if (item.comment_id !== null) moveComment(app, item.ticket_id, item.id)
  const aboutTickets = items.filter((item) => item.comment_id === null)
  for (const item of aboutTickets) app.db.run('DELETE FROM message_items WHERE id = ?', item.id)
  const changed = new Set(wanted.filter((item) => item.is_change).map((item) => item.ticket_id))
  for (const ticketId of new Set(wanted.filter((item) => item.comment_id === null).map((item) => item.ticket_id))) {
    tellReceiver(app, ticketId, changed.has(ticketId))
  }
  for (const { ticket_id: ticketId, key } of items) reportTicket(app, { id: ticketId, key })
  dropStaleItems(app, id, true)
}

/**
 * It has a ticket that changed its receiver, and it is not known yet whether an older message about the ticket arrived.
 * If it did, the receiver of now perhaps has the ticket already.
 */
function waitsForOlder(app: App, message: MessageRow): boolean {
  const older = app.db.all<{ id: number }>(
    `SELECT DISTINCT m.id FROM message_items i
       JOIN message_items o ON o.ticket_id = i.ticket_id AND o.message_id < i.message_id
       JOIN messages m ON m.id = o.message_id
     WHERE i.message_id = ? AND i.is_moved = 1
       AND m.first_attempt_at IS NOT NULL AND m.state IN ('pending', 'sending', 'failed')`,
    message.id,
  )
  return older.some(({ id }) => misplacedItems(app, messageById(app, id)!).length > 0)
}

/** The last look before a send. The receiver of now has these tickets from an earlier message. */
function dropKnownTickets(app: App, messageId: number): void {
  const moved = itemsOf(app, messageId).filter((item) => item.is_moved)
  const known = moved.filter((item) => wasAnnounced(app, ticketById(app, item.ticket_id)!))
  if (known.length === 0) return
  for (const item of known) {
    app.db.run('DELETE FROM message_items WHERE id = ?', item.id)
    reportTicket(app, { id: item.ticket_id, key: item.key })
  }
  dropStaleItems(app, messageId)
}

/* What happened to a started ticket. */

export function lastMessageState(app: App, ticketId: number): DeliveryState | undefined {
  return app.db.get<{ state: DeliveryState }>(
    `SELECT state FROM messages
     WHERE id = (SELECT MAX(message_id) FROM message_items WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT} AND is_obsolete = 0)`,
    ticketId,
  )?.state
}

/** The last message about this start that arrived. An earlier start of the same ticket does not count. */
function lastArrival(app: App, start: StartRow): (MessageRow & { thread_id: string; count: number }) | undefined {
  return app.db.get(
    `SELECT *, COUNT(*) OVER () AS count FROM messages
     WHERE id IN (SELECT message_id FROM message_items WHERE ticket_id = ? AND ${IS_ANNOUNCEMENT})
       AND id > ? AND state = 'sent'
     ORDER BY id DESC LIMIT 1`,
    start.ticket_id,
    start.last_message_id,
  )
}

/** Null if no message about this start arrived yet. */
export function factsOf(app: App, start: StartRow): (StartFacts & { threadId: string }) | null {
  const message = lastArrival(app, start)
  if (!message) return null
  return {
    threadId: message.thread_id,
    sends: start.sends,
    arrivals: message.count,
    sentAt: message.attempt_at!,
    turn: app.t3db.turnOf(message.thread_id, message.ref, searchStart(message.first_attempt_at!)),
    chat: app.t3db.chatState(message.thread_id),
  }
}

/* What the board shows. */

/**
 * Outside of Todo only an uncertain announcement counts, because the user has to decide about it. The message
 * that the ticket became urgent counts until it arrived, if the announcement has nothing to show.
 */
export function deliveryOfTicket(
  app: App,
  { id, status }: Pick<TicketRow, 'id' | 'status'>,
  wakes: OpenWakes = new Map(),
): Delivery | null {
  const newest = (kind: string) =>
    deliveryWhere(
      app,
      `m.id = (SELECT MAX(message_id) FROM message_items JOIN messages ON messages.id = message_id
         WHERE ticket_id = ? AND ${kind} AND is_obsolete = 0)`,
      id,
      wakes,
    )
  const last = newest(IS_ANNOUNCEMENT)
  const announcement = status === 'todo' || last?.state === 'uncertain' ? last : null
  if (announcement && announcement.state !== 'sent') return announcement
  return newest(`is_change = 1 AND ${IS_LIVE}`) ?? announcement
}

export function deliveryOfComment(app: App, commentId: number, wakes?: OpenWakes): Delivery | null {
  return deliveryWhere(app, 'm.id = (SELECT message_id FROM message_items WHERE comment_id = ?)', commentId, wakes)
}

export function deliveryOfQuestion(app: App, questionNumber: number, wakes?: OpenWakes): Delivery | null {
  return deliveryWhere(app, 'm.question_number = ?', questionNumber, wakes)
}

function deliveryWhere(app: App, condition: string, id: number, wakes?: OpenWakes): Delivery | null {
  const message = app.db.get<MessageRow>(`${SELECT_MESSAGE} WHERE ${condition}`, id)
  return message ? toDelivery(app, message, wakes) : null
}

function toDelivery(app: App, message: MessageRow, wakes?: OpenWakes): Delivery {
  const { id, state } = message
  if (state !== 'pending') return { id, state, reason: null, error: message.error }
  if (message.target === null) return { id, state, reason: 'no_orchestrator', error: chatProblem(app, message) }
  const cause = causeOf(app, message, wakes)
  if (cause?.id === id && isHeldByLoss(message)) return { id, state, reason: 'no_dispatcher', error: message.error }
  return { id, state, reason: cause?.waits_for_input ? 'thread_input' : null, error: cause?.error ?? null }
}

/**
 * The message whose problem keeps this pending one back: itself, or the one that starts its dispatcher. The problem of
 * that one comes first, also for a dispatcher that the board shows as lost. Null if it waits for the next dispatcher, or
 * for one that the board starts soon. That is no problem, so the board shows none. An old error of a send says nothing
 * about a message that waits for another one.
 */
function causeOf(app: App, message: MessageRow, wakes: OpenWakes = new Map()): OpenWake | null {
  if (message.target === null) return message
  const wake = isWake(message) || !message.to_dispatcher ? undefined : openWake(app, message.target, wakes)
  if (wake && (wake.waits_for_input || wake.error !== null)) return wake
  if (isHeldByLoss(message)) return isLossShown(app, message) ? message : null
  return wake ?? message
}

function isLossShown(app: App, { target }: MessageRow): boolean {
  return isShown(app, currentDispatcher(app, target!)!, Date.now())
}

/** Why the registered chat does not count. Null if it is live, or if there is none. */
function chatProblem(app: App, message: MessageRow): string | null {
  const { chat_state: state, chat_name: name } = message
  if (message.to_ordered) {
    // The chat of the area that gets the message, so it can be the one of the main part.
    return orderedText(message.receiving_id === null ? projectLabel(app, message.area_project_id!) : message.area_name!)
  }
  if (state === 'settled') return settledText(name)
  return state === 'gone' ? `${chatOf(name)} is archived or deleted.` : null
}

const chatOf = (name: string | null) => `The orchestrator chat${name === null ? '' : ` of ${name}`}`
export const settledText = (name: string | null): string => `${chatOf(name)} is settled in T3 Code.`
export const orderedText = (label: string): string => `The board is launching the orchestrator for ${label}.`

/**
 * The user would lose a comment, or the chat gets or got a message about a ticket that is gone. The board shows no
 * uncertain message that another area got the ticket from, so nobody has to decide about that one.
 */
export function hasUndeliveredNews(app: App, ticketId: number): boolean {
  const item = app.db.get(
    `SELECT 1 FROM message_items JOIN messages ON messages.id = message_id
     WHERE ticket_id = ? AND ${IS_LIVE} AND (comment_id IS NOT NULL OR state = 'sending'
       OR (state = 'uncertain' AND is_obsolete = 0))`,
    ticketId,
  )
  return item !== undefined
}

/* Controls of the user. */

function requestedMessage(app: App, id: number): MessageRow {
  const message = messageById(app, id)
  if (!message) throw notFound('This message does not exist')
  return message
}

/** For an uncertain message this can send it a second time. */
export function retryDelivery(app: App, actor: Actor, id: number): Delivery {
  requireHuman(actor)
  // The user can have settled or reopened the chat a moment ago. Not in the transaction, because a conflict undoes that.
  refreshChats(app)
  return app.db.tx(() => {
    const message = requestedMessage(app, id)
    const cause = message.state === 'pending' ? causeOf(app, message) : null
    const hasProblem = cause !== null && (cause.error !== null || cause.waits_for_input === 1)
    const isStuck = hasProblem || (message.state === 'pending' && message.target === null)
    if (!isStuck && message.state !== 'failed' && message.state !== 'uncertain') {
      throw conflict(`The message is ${message.state}, so there is nothing to try again`)
    }
    // For a started ticket the board replaces a chat that is gone with a new one.
    const isMainGone = message.receiving_id === null && message.to_state === 'gone'
    const canStartChat = message.news === 'starts' && isMainGone && message.state !== 'pending'
    // The worker first gives a ticket of another area to its receiver.
    const canGo = message.target !== null || canStartChat || misplacedItems(app, message).length > 0
    if (!canGo) throw conflict(noTargetText(app, message))
    app.db.run(
      `UPDATE messages SET state = 'pending', attempts = 0, failures = 0, retries = retries + 1, send_anyway = ?,
         waits_for_input = 0, next_try_at = ?, error = NULL, updated_at = ?
       WHERE id = ?`,
      message.state === 'uncertain' ? 1 : message.send_anyway,
      now(),
      now(),
      id,
    )
    if (cause !== null && cause.id !== id) makeDue(app, cause.id)
    dropStaleItems(app, id)
    reportChange(app, message)
    return toDelivery(app, messageById(app, id)!)
  })
}

/** Its state stays, also if its send runs now. */
function makeDue(app: App, id: number): void {
  const time = now()
  app.db.run('UPDATE messages SET waits_for_input = 0, next_try_at = ?, error = NULL, updated_at = ? WHERE id = ?', time, time, id)
}

/** The thread that gets the message now. */
export function targetOfDelivery(app: App, id: number): string | null {
  return requestedMessage(app, id).target
}

export function deliveryOf(app: App, id: number): Delivery {
  return toDelivery(app, requestedMessage(app, id))
}

function noTargetText(app: App, message: MessageRow): string {
  const problem = chatProblem(app, message)
  if (problem === null) return 'Register an orchestrator chat first.'
  if (message.to_ordered) return problem
  return `${problem} ${message.chat_state === 'settled' ? 'Reopen it there, or choose' : 'Choose'} another chat.`
}

/** The user saw the message in the thread. */
export function resolveDelivery(app: App, actor: Actor, id: number): Delivery {
  requireHuman(actor)
  return app.db.tx(() => {
    const message = requestedMessage(app, id)
    if (message.state !== 'uncertain') {
      throw conflict(`The message is ${message.state}. Only an uncertain one can be resolved.`)
    }
    finish(app, message, 'sent', null)
    return toDelivery(app, messageById(app, id)!)
  })
}

/* The worker. */

export interface OutboxWorker {
  /** Sends all due messages, one at a time per thread. */
  pump(): void
  /** Finds out what happened to the sends of an earlier server process. */
  recover(): void
}

export function createOutboxWorker(app: App): OutboxWorker {
  /** The message that each busy thread works on. */
  const busy = new Map<string, number>()
  let timer: NodeJS.Timeout | undefined

  function occupy(threadId: string, message: MessageRow, work: Promise<void>): void {
    busy.set(threadId, message.id)
    work
      .catch((error) => {
        app.log('error', 'message.error', { id: message.id, error: messageOf(error) })
        giveUpAfterError(app, message.id)
      })
      .finally(() => busy.delete(threadId))
      .then(pump)
  }

  function pump(): void {
    clearTimeout(timer)
    let nextTry = Infinity
    const isBusy = (threadId: string, id: number) => busy.has(threadId) || [...busy.values()].includes(id)
    for (const message of misplacedMessages(app)) {
      if (!isBusy(message.thread_id!, message.id)) occupy(message.thread_id!, message, reconcileMisplaced(app, message.id))
    }
    cancelObsoleteSwitches(app)
    const open = openMessages(app)
    for (const message of nextMessages(app, open)) {
      const threadId = message.target!
      if (isBusy(threadId, message.id) || isHeldBack(message, open)) continue
      const dueAt = Date.parse(message.next_try_at)
      if (dueAt <= Date.now()) occupy(threadId, message, deliver(app, message.id, threadId))
      else nextTry = Math.min(nextTry, dueAt)
    }
    if (nextTry !== Infinity) timer = setTimeout(pump, Math.max(0, nextTry - Date.now()))
  }

  return {
    pump,
    recover() {
      for (const message of app.db.all<MessageRow>(`${SELECT_MESSAGE} WHERE m.state = 'sending'`)) {
        occupy(message.thread_id!, message, recoverSend(app, message))
      }
    },
  }
}

// A switch can expire even if its receiver, a wake or an uncertain attempt prevents the next send.
function cancelObsoleteSwitches(app: App): void {
  // Match the partial index on open messages.
  const pending = app.db.all<MessageRow>(
    `${SELECT_MESSAGE} WHERE m.state IN ('pending', 'sending') AND m.state <> 'sending' AND m.news = 'token_saver'`,
  )
  const obsolete = pending.filter((message) => isObsoleteSwitch(app, message))
  if (obsolete.length === 0) return
  app.db.tx(() => {
    for (const message of obsolete) cancelMessage(app, message.id)
  })
}

/** In the order of the send. */
function openMessages(app: App): MessageRow[] {
  return app.db.all<MessageRow>(
    `${SELECT_MESSAGE} WHERE m.state IN ('pending', 'sending')
     ORDER BY m.state = 'sending' DESC, is_urgent DESC, m.id`,
  )
}

/**
 * Only messages with a receiver that does not wait for its start. For tickets and notes only the first open one of
 * each project and receiver. Other messages can wait long without holding back the next one.
 */
function nextMessages(app: App, open: MessageRow[]): MessageRow[] {
  const first = new Set<string>()
  return open.filter((message) => {
    if (message.news === 'tickets' || message.news === 'notes') {
      const key = `${message.news} ${message.project_id} ${message.target}`
      if (first.has(key)) return false
      first.add(key)
    }
    const canGo = message.state === 'pending' && message.target !== null && !isHeldByLoss(message)
    return canGo && !waitsForWake(message, open) && !waitsForOlder(app, message)
  })
}

/** The messages that start a dispatcher go to it one after the other, and all others to this thread wait for them. */
function waitsForWake(message: MessageRow, open: MessageRow[]): boolean {
  const ids = open.filter((other) => isWake(other) && other.target === message.target).map(({ id }) => id)
  return ids.length > 0 && Math.min(...ids) !== message.id
}

/** The board keeps the messages of a lost dispatcher. Only a note or a wake can start one again that still exists. */
function isHeldByLoss(message: MessageRow): boolean {
  const { news, target_loss: loss } = message
  return keepsAll(loss) || (loss !== null && news !== 'notes' && !isWake(message))
}

/**
 * Saves the loss of a dispatcher that is gone. Returns whether the message has to wait for a dispatcher, or goes to
 * another thread now.
 */
function holdIfGone(app: App, message: MessageRow): boolean {
  const { target, to_dispatcher: toDispatcher, target_loss: loss } = message
  if (toDispatcher && !keepsAll(loss) && app.t3db.chatState(target!) === 'gone') {
    const gone = goneLoss(app.t3db.lastTurn(target!))
    app.db.tx(() => saveLoss(app, target!, gone))
  }
  const current = messageById(app, message.id)!
  return current.target !== target || isHeldByLoss(current)
}

/**
 * An urgent message that waits goes before all later ones for the same thread. One with started tickets only does
 * this when it is due, because it can wait long. Each try that does not send it gives it a new time. Nothing goes before
 * the start of a dispatcher, see waitsForWake.
 */
function isHeldBack(message: MessageRow, open: MessageRow[]): boolean {
  if (isWake(message)) return false
  const first = open.find((other) => {
    const canGoFirst = other.news !== 'starts' || Date.parse(other.next_try_at) <= Date.now()
    const goesFirst = other.is_urgent && other.state === 'pending' && canGoFirst && !isHeldByLoss(other)
    return other.id === message.id || (goesFirst && other.target === message.target)
  })
  return first !== undefined && first.id !== message.id
}

async function deliver(app: App, id: number, threadId: string): Promise<void> {
  const unclear = await app.t3.inOnePlace((t3) => checkAndSend(app, id, threadId, t3))
  if (unclear) await settleSend(app, unclear.message, unclear.error, unclear.urgent)
}

/** Returns the message if its send ended with an error, so that it is not clear whether it arrived. */
async function checkAndSend(
  app: App,
  id: number,
  threadId: string,
  t3: T3Calls,
): Promise<{ message: MessageRow; error: string; urgent: number[] } | null> {
  refreshChats(app)
  const message = messageById(app, id)
  if (message?.state !== 'pending' || message.target !== threadId) return null
  if (message.first_attempt_at !== null && !reconcile(app, message)) return null

  if (holdIfGone(app, message) || !app.db.tx(() => isReportReady(app, message))) return null
  if (message.news === 'starts' && isProjectGone(app, message)) {
    return save(app, message, (current) => holdBack(app, current, PROJECT_GONE))
  }
  const shown = await showThread(app, threadId, t3)
  if (!shown.ok || shown.data.pendingRequestCount > 0) {
    return saveWait(app, message, (current) => {
      if (shown.ok) waitForInput(app, current)
      else postpone(app, current, shown.error)
    })
  }

  if (NEEDS_CONNECTION.includes(message.news) && !(await app.connection.isOnline())) {
    return saveWait(app, message, (current) => holdBack(app, current, OFFLINE))
  }
  const sending = beginSend(app, id, threadId)
  if (!sending) return null
  const result = await t3.sendMessage(threadId, sending.text)
  if (!result.ok) return { message: sending.message, error: result.error, urgent: sending.urgent }
  return save(app, sending.message, (current) => finishSend(app, current, sending.urgent))
}

/** Looks for the arrival of an earlier attempt. Returns whether the message is still necessary. */
function reconcile(app: App, message: MessageRow): boolean {
  const arrived = hasArrived(app, message)
  if (arrived) save(app, message, (current) => finish(app, current, 'sent', null))
  else if (arrived === null && UNTIL_ARRIVAL.includes(message.news)) {
    save(app, message, (current) => holdBack(app, current, UNCERTAIN))
  } else if (arrived === null && !message.send_anyway) {
    save(app, message, (current) => finish(app, current, 'uncertain', UNCERTAIN))
  } else return isStillNeeded(app, message.id)
  return false
}

/** After the check for the arrival, archived tickets and the ones of other areas leave the message. */
function isStillNeeded(app: App, id: number): boolean {
  return app.db.tx(() => {
    dropStaleItems(app, id, true)
    leaveMisplaced(app, id)
    const message = messageById(app, id)
    if (message?.state !== 'pending') return false
    moveRestoredTickets(app, message)
    dropStaleItems(app, id, true)
    return messageById(app, id)!.state === 'pending'
  })
}

/** Never rejects. After an error the thread stays busy for a while, because the worker selects the message again. */
async function reconcileMisplaced(app: App, id: number): Promise<void> {
  const message = messageById(app, id)
  if (message?.state !== 'pending' && message?.state !== 'failed') return
  try {
    reconcile(app, message)
  } catch (error) {
    app.log('error', 'message.error', { id, error: messageOf(error) })
    await sleep(app.config.timing.inputRetryMs)
  }
}

/**
 * Returns null if the message changed during the check, or if an urgent one came that goes first. Then the
 * worker looks at the messages again. The result has the ids of the tickets that the text calls urgent.
 */
function beginSend(
  app: App,
  id: number,
  threadId: string,
): { message: MessageRow; text: string; urgent: number[] } | null {
  return app.db.tx(() => {
    refreshChats(app)
    const checked = messageById(app, id)
    if (!checked || holdIfGone(app, checked)) return null
    // The dispatcher can have ordered its renewal during the check of the thread.
    const open = openMessages(app)
    if (waitsForWake(checked, open) || isHeldBack(checked, open)) return null
    dropStaleItems(app, id, true)
    // A ticket can have changed its area since the look for the arrival. A message without an attempt has no such item.
    if (checked.first_attempt_at !== null) leaveMisplaced(app, id)
    if (waitsForOlder(app, checked)) return null
    dropKnownTickets(app, id)
    const message = messageById(app, id)
    if (message?.state !== 'pending' || message.target !== threadId) return null
    if (Date.parse(message.next_try_at) > Date.now()) return null
    if (message.news === 'starts' && !isStartReady(app, message)) return null
    if (!isReportReady(app, message)) return null
    if (message.news === 'questions') takeQuestions(app, id, threadId)
    let text = textOf(app, message)
    if (message.news !== 'clear' && message.area_project_id !== null && goesToOrchestrator(app, message)) {
      const receiver = { projectId: message.area_project_id, subProjectId: message.target_area_id }
      text = withTokenSaverNotice(text, message.ref, tokenSaverLevel(app, receiver))
    }
    const urgent = itemsOf(app, id).filter((item) => item.comment_id === null && item.priority === 'urgent')
    app.db.run(
      `UPDATE messages SET state = 'sending', thread_id = :thread, receiver_sub_project_id = :area, attempt_at = :time,
         first_attempt_at = MIN(COALESCE(first_attempt_at, :time), :time), attempts = attempts + 1, send_anyway = 0,
         waits_for_input = 0, error = NULL, has_sign_in_rule = :rule, updated_at = :time
       WHERE id = :id`,
      { thread: threadId, area: message.target_area_id, rule: Number(needsSignInRule(app, message)), time: now(), id },
    )
    if (message.news === 'starts') countSend(app, id)
    reportChange(app, message)
    return { message: messageById(app, id)!, text, urgent: urgent.map((item) => item.ticket_id) }
  })
}

function isProjectGone(app: App, message: MessageRow): boolean {
  return projectById(app, message.project_id).hidden === 1
}

/** The last check of a message with started tickets. If it is not ready, it waits or is cancelled. */
function isStartReady(app: App, message: MessageRow): boolean {
  if (isProjectGone(app, message)) {
    holdBack(app, message, PROJECT_GONE)
    return false
  }
  const isReady = checkTurns(app, message)
  if (messageById(app, message.id)!.state !== 'pending') return false
  if (!isReady) {
    holdBack(app, message, null)
    return false
  }
  moveRestoredTickets(app, message)
  dropStaleItems(app, message.id)
  return messageById(app, message.id)!.state === 'pending'
}

/** Two waiters can have the same receiver, also after a later change of the dispatcher. */
export const HEARD_SIGN_IN_DONE = `SELECT 1 FROM messages WHERE news = 'sign_in_done' AND body = ? AND thread_id = ?
  AND state IN ('sending', 'sent') AND attempt_at >= ? AND id <> ?`

/** Whether a report still applies. All others are ready. In the transaction of the caller. */
function isReportReady(app: App, message: MessageRow): boolean {
  if (message.news === 'questions') {
    const open = app.db.get(
      "SELECT 1 FROM questions WHERE status = 'open' AND dialog_message_id = ? AND dialog_thread_id = ?",
      message.id, message.target,
    )
    if (open) return true
    cancelMessage(app, message.id)
    return false
  }
  if (message.news === 'sign_in') {
    const row = signInOfMessage(app, message.id)
    if (row?.is_open && row.dialog_thread_id === message.target) return true
    cancelMessage(app, message.id)
    return false
  }
  if (message.news === 'sign_in_done') {
    const heard = app.db.get(HEARD_SIGN_IN_DONE, message.body, message.target, message.created_at, message.id)
    const expired = Date.now() - Date.parse(message.created_at) > KEPT_WAIT_MS
    if (!heard && !expired && app.t3db.chatState(message.target!) !== 'gone') return true
    cancelMessage(app, message.id)
    return false
  }
  if (message.news === 'token_saver') return isTokenSaverReady(app, message)
  if (message.news === 'stalls') return isStallReady(app, message)
  if (message.news === 'loss') return isLossReady(app, message)
  if (isWake(message)) return isWakeReady(app, message)
  return (message.news !== 'sub_project' && message.news !== 'role') || isRoleReady(app, message)
}

function isObsoleteSwitch(app: App, message: MessageRow): boolean {
  if (message.area_deleted || message.hidden || message.own_chat === null) return true
  if (Date.now() - Date.parse(message.created_at) > 24 * 3_600_000) return true
  // Even a cancelled switch replaces an earlier attempt.
  return app.db.get(
    "SELECT 1 FROM messages WHERE news = 'token_saver' AND project_id = ? AND sub_project_id IS ? AND id > ?",
    message.project_id,
    message.sub_project_id,
    message.id,
  ) !== undefined
}

function isTokenSaverReady(app: App, message: MessageRow): boolean {
  if (!isObsoleteSwitch(app, message)) {
    const time = new Date()
    const agents = agentsNow(app, message.own_chat!, null, time)
    if (agents === null) {
      if (app.agentWatch.isOff) cancelMessage(app, message.id)
      else holdBack(app, message, UNREADABLE)
      return false
    }
    const { members } = treeOf(app, { projectId: message.project_id, subProjectId: message.sub_project_id })
    if (agents.some((agent) => !members.has(agent.threadId) && isAgentBusy(agent, time.getTime()))) return true
  }
  cancelMessage(app, message.id)
  return false
}

/** The sub-project can be deleted, or its chat cleared or replaced by one that has its own message. */
function isRoleReady(app: App, message: MessageRow): boolean {
  const { chat, hidden } = areaOf(app, message.project_id, message.sub_project_id)
  const isOld = message.news === 'role' && app.db.get(
    "SELECT 1 FROM messages WHERE sub_project_id = ? AND news = 'role' AND id > ? AND state <> 'cancelled'",
    message.sub_project_id,
    message.id,
  )
  if (!message.area_deleted && !hidden && !isOld && (message.news !== 'role' || chat !== null)) return true
  cancelMessage(app, message.id)
  return false
}

/** A loss that ended or that has a newer message is not worth this one. If it is not ready, it waits or is cancelled. */
function isLossReady(app: App, message: MessageRow): boolean {
  const dispatcher = lossOfMessage(app, message)
  if (!dispatcher || isProjectGone(app, message)) {
    cancelLossMessage(app, message.id)
    return false
  }
  if (!refreshLoss(app, message, dispatcher)) return false
  // It can still be the message about this loss, with another reason.
  if (lossOfMessage(app, message)) return true
  cancelLossMessage(app, message.id)
  return false
}

/** Only for the present dispatcher. One that somebody else started again needs no wake after its failed turn. */
function isWakeReady(app: App, message: MessageRow): boolean {
  const dispatcher = message.to_dispatcher ? currentDispatcher(app, message.target!) : undefined
  const wasForAnother = message.first_attempt_at !== null && message.thread_id !== message.target
  if (dispatcher && !wasForAnother && !isProjectGone(app, message)) {
    if (message.body !== 'failed') return true
    if (dispatcher.lost_reason === 'failed') {
      if (!refreshLoss(app, message, dispatcher)) return false
      const current = currentDispatcher(app, dispatcher.thread_id)!
      // Without a wake to count, a turn completed since then, and the watch wakes it after the new failure.
      if (current.lost_reason === 'failed' && current.wakes > 0) {
        // It can have failed again while the wake waited, for example at a usage limit. The user does not wait for that.
        if (current.wakes > MAX_WAKES || isQuiet(app, current, Date.now())) return true
        holdBack(app, message, null)
        return false
      }
    }
  }
  cancelWake(app, message.id)
  return false
}

/** The last look at a lost dispatcher before a message about it. Returns false if the message has to wait. */
function refreshLoss(app: App, message: MessageRow, dispatcher: DispatcherRow): boolean {
  const result = refreshDispatcher(app, dispatcher, Date.now())
  if (result === 'done') return true
  holdBack(app, message, result === 'unreadable' ? UNREADABLE : null)
  return false
}

/**
 * Saves what the last turns changed for the dispatcher: a loss, its end, or the count of the wakes. Each decision about a
 * loss needs it. In the transaction of the caller. 'wait' if another run failed, but its end is not known yet.
 */
export function refreshDispatcher(
  app: App,
  dispatcher: DispatcherRow,
  time: number,
  stallIn: (turn: LastTurn) => Stall | null = () => null,
): 'done' | 'wait' | 'unreadable' {
  const turn = app.t3db.lastTurn(dispatcher.thread_id)
  if (!turn || !refreshWakes(app, dispatcher)) return 'unreadable'
  const loss = nextLoss(dispatcher, turn, stallIn(turn), time, app.agentWatch.awakeSince, app.config.timing)
  if (loss === 'wait') return 'wait'
  if (loss === 'back') endLoss(app, dispatcher)
  else if (loss) saveLoss(app, dispatcher.thread_id, loss)
  return 'done'
}

function lossOfMessage(app: App, message: MessageRow): (DispatcherRow & { lost_since: string }) | undefined {
  return app.db.get(
    `SELECT * FROM dispatchers WHERE alert_id = ? AND lost_reason IS NOT NULL AND ${isDispatcherNow('dispatchers.thread_id')}`,
    message.id,
  )
}

/** The user can order it again, for example after the project is back. */
function cancelLossMessage(app: App, id: number): void {
  if (app.db.run('UPDATE dispatchers SET alert_id = NULL WHERE alert_id = ?', id) > 0) reportReceivers(app)
  cancelMessage(app, id)
}

/** The dispatcher works again, so it gets what the board kept. */
export function endLoss(app: App, dispatcher: DispatcherRow): void {
  clearLoss(app, dispatcher.thread_id)
  makeBoardMessagesDue(app, dispatcher.project_id)
}

/**
 * The only check of a message with stalls before a send, in the transaction of the caller. Stalls that ended
 * leave it. If it is not ready, it waits or is cancelled.
 */
function isStallReady(app: App, message: MessageRow): boolean {
  if (app.agentWatch.isOff) {
    holdBack(app, message, UNREADABLE)
    return false
  }
  // The chat is the root of the agents, also if its dispatcher gets the message.
  const area = { projectId: message.project_id, subProjectId: message.sub_project_id }
  const { chat: chatId, hidden } = areaOf(app, area.projectId, area.subProjectId)
  const chat = chatId === null ? 'gone' : app.t3db.chatState(chatId)
  if (chatId === null || hidden || chat === 'gone') {
    cancelStallMessage(app, message.id)
    return false
  }
  const time = new Date()
  // After a sleep of the Mac the next check decides from when the time without activity counts.
  if (!isAwake(app.agentWatch, time.getTime(), app.config.timing)) {
    holdBack(app, message, null)
    return false
  }
  const agents = chat === null ? null : agentsNow(app, chatId, null, time)
  if (!agents) {
    if (messageById(app, message.id)!.state === 'pending') holdBack(app, message, UNREADABLE)
    return false
  }
  const { awakeSince } = app.agentWatch
  const tree = treeOf(app, area)
  const stalls = stallsOf(app, message.id)
  const ended = stalls.filter(
    (stall) =>
      stall.chat_id !== chatId ||
      !canStall(tree, stall.thread_id, stall.kind) ||
      !isStillStalled(stall, agents, time.getTime(), awakeSince, app.config.timing),
  )
  for (const { id } of ended) app.db.run('DELETE FROM agent_stalls WHERE id = ?', id)
  if (ended.length < stalls.length) return true
  cancelStallMessage(app, message.id)
  return false
}

/** The agents below a chat, always with its dispatcher. Null if T3 Code cannot tell now what they do. */
export function agentsNow(app: App, chatId: string, dispatcherId: string | null, time: Date): T3Agent[] | null {
  if (app.agentWatch.isOff) return null
  try {
    return app.t3db.readAgents(chatId, agentsSince(time), dispatcherId)
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error
    turnOffWatch(app, error)
    return null
  }
}

function stallsOf(app: App, messageId: number): StallRow[] {
  return app.db.all<StallRow>('SELECT * FROM agent_stalls WHERE message_id = ? ORDER BY id', messageId)
}

/** Without its rows a later check can find the same stall again. */
function cancelStallMessage(app: App, id: number): void {
  app.db.run('DELETE FROM agent_stalls WHERE message_id = ?', id)
  cancelMessage(app, id)
}

/** The messages that waited for it can go now. */
function cancelWake(app: App, id: number): void {
  cancelMessage(app, id)
  reportReceivers(app)
}

function cancelMessage(app: App, id: number): void {
  app.db.run(
    "UPDATE messages SET state = 'cancelled', error = NULL, waits_for_input = 0, updated_at = ? WHERE id = ?",
    now(),
    id,
  )
}

/**
 * Until the next start of the server. Without a matching T3 Code database no stall can be checked. A message with
 * an attempt has perhaps arrived, so it waits and keeps its stalls. Else the chat could get them a second time.
 */
export function turnOffWatch(app: App, error: SchemaError): void {
  app.db.tx(() => {
    const waiting = app.db.all<{ id: number }>(
      "SELECT id FROM messages WHERE news = 'stalls' AND state = 'pending' AND first_attempt_at IS NULL",
    )
    for (const { id } of waiting) cancelStallMessage(app, id)
  })
  if (app.agentWatch.isOff) return
  app.agentWatch.isOff = true
  app.log('warn', 'agents.off', { error: error.message })
}

async function recoverSend(app: App, message: MessageRow): Promise<void> {
  await app.t3.waitForOldSend(message.thread_id!, message.attempt_at!)
  // The tickets of its text can have changed since then.
  await settleSend(app, message, NOT_ARRIVED, [])
}

/** Finds out whether a send with an unclear result arrived. */
async function settleSend(app: App, message: MessageRow, error: string, urgent: number[]): Promise<void> {
  let arrived = hasArrived(app, message)
  if (arrived === false) {
    await sleep(app.config.timing.settleMs)
    arrived = hasArrived(app, message)
  }
  refreshChats(app)
  save(app, message, (current) => {
    if (arrived) finishSend(app, current, urgent)
    // A close or a lost chat during the send could not cancel the request while it was sending.
    else if ((current.news === 'questions' || current.news === 'sign_in') && !isReportReady(app, current)) return
    else if (isWake(current) && isForAnother(app, current)) cancelWake(app, current.id)
    // Its area cannot get a message any more.
    else if (current.area_deleted && current.news !== 'sign_in_done' && UNTIL_ARRIVAL.includes(current.news)) cancelReport(app, current)
    else if (arrived === false && wasSentToLostReceiver(app, current)) takeBack(app, current)
    else if (UNTIL_ARRIVAL.includes(current.news)) postpone(app, current, arrived === null ? UNCERTAIN : error)
    else if (arrived === null) finish(app, current, 'uncertain', UNCERTAIN)
    else if (current.attempts >= MAX_ATTEMPTS || isLastSend(app, current)) finish(app, current, 'failed', error)
    else postpone(app, current, error)
  })
}

/**
 * The message did not arrive in a chat that does not count now, in the dispatcher of a settled chat or in a dispatcher
 * that is gone, and it waits for another thread or goes to one.
 */
function wasSentToLostReceiver(app: App, message: MessageRow): boolean {
  const threadId = message.thread_id!
  if (message.target !== threadId && (isReceiverSettled(app, message) || isInactiveChat(app, threadId))) return true
  if (!isDispatcher(app, threadId) || app.t3db.chatState(threadId) !== 'gone') return false
  return message.target !== threadId || holdIfGone(app, message)
}

/** The dispatcher that got the last attempt is not the present one any more, or it is gone. */
function isForAnother(app: App, message: MessageRow): boolean {
  const { dispatcher } = areaOf(app, message.project_id, message.sub_project_id)
  return dispatcher !== message.thread_id || holdIfGone(app, message)
}

/** The chat of the area that got the last attempt. The message can be about another one. */
function isReceiverSettled(app: App, { area_project_id: projectId, receiver_sub_project_id: areaId }: MessageRow): boolean {
  const chat = projectId === null ? null : areaOf(app, projectId, areaId).chat
  return chat !== null && savedState(app, chat) === 'settled'
}

/** A report that nobody wants any more. */
function cancelReport(app: App, message: MessageRow): void {
  if (message.news === 'stalls') cancelStallMessage(app, message.id)
  else if (message.news === 'loss') cancelLossMessage(app, message.id)
  else if (isWake(message)) cancelWake(app, message.id)
  else cancelMessage(app, message.id)
}

/** The send does not count, so that a settled chat or the loss of a dispatcher never uses up the last one. */
function takeBack(app: App, message: MessageRow): void {
  app.db.run(
    `UPDATE messages SET state = 'pending', attempts = attempts - 1, waits_for_input = 0, error = NULL,
       next_try_at = :time, updated_at = :time WHERE id = :id`,
    { time: now(), id: message.id },
  )
  if (message.news === 'starts') countSend(app, message.id, -1)
  dropStaleItems(app, message.id)
  reportChange(app, message)
  app.log('info', 'message.taken-back', { id: message.id })
}

function isLastSend(app: App, message: MessageRow): boolean {
  if (message.news !== 'starts') return false
  const starts = startsOfMessage(app, message.id)
  return starts.length > 0 && starts.every(({ sends }) => sends >= MAX_SENDS)
}

function hasArrived(app: App, message: MessageRow): boolean | null {
  // The same command of somebody else has the same effect, so a mix-up does no harm.
  if (message.news === 'clear' && message.body !== '/clear') {
    return app.t3db.hasCommand(message.thread_id!, message.body!, searchStart(message.first_attempt_at!))
  }
  return app.t3db.hasUserMessage(message.thread_id!, message.ref, searchStart(message.first_attempt_at!))
}

/** Saves a result, unless the message was deleted or changed its state in the meantime. */
function save(app: App, message: MessageRow, write: (current: MessageRow) => void): null {
  app.db.tx(() => {
    const current = messageById(app, message.id)
    if (current?.state === message.state) write(current)
  })
  return null
}

/**
 * Saves why a message waits, except if its chat was settled, or its dispatcher was lost, in the meantime. Then this is
 * the reason. With another target the worker looks at it again.
 */
function saveWait(app: App, message: MessageRow, write: (current: MessageRow) => void): null {
  refreshChats(app)
  return save(app, message, (current) => {
    if (current.target === message.target && !holdIfGone(app, current)) write(current)
  })
}

/** The next try first looks whether the message arrived, so this is also safe after a send. */
function giveUpAfterError(app: App, id: number): void {
  app.db.tx(() => {
    const message = messageById(app, id)
    if (message?.state === 'sending' && isLastSend(app, message)) finish(app, message, 'failed', INTERNAL_ERROR)
    else if (message?.state === 'pending' || message?.state === 'sending') postpone(app, message, INTERNAL_ERROR)
  })
}

function waitForInput(app: App, message: MessageRow): void {
  app.db.run(
    'UPDATE messages SET waits_for_input = 1, next_try_at = ?, error = NULL, updated_at = ? WHERE id = ?',
    new Date(Date.now() + app.config.timing.inputRetryMs).toISOString(),
    now(),
    message.id,
  )
  reportChange(app, message)
  app.log('info', 'message.waits-for-input', { id: message.id })
}

/** A message with started tickets, stalls or a loss waits. This is no failure. */
function holdBack(app: App, message: MessageRow, reason: string | null): void {
  app.db.run(
    'UPDATE messages SET waits_for_input = 0, next_try_at = ?, error = ?, updated_at = ? WHERE id = ?',
    new Date(Date.now() + app.config.timing.inputRetryMs).toISOString(),
    reason,
    now(),
    message.id,
  )
  reportChange(app, message)
  app.log('info', 'message.held', { id: message.id, reason: reason ?? undefined })
}

function postpone(app: App, message: MessageRow, error: string): void {
  const { retry1Ms, retry2Ms, retry3Ms } = app.config.timing
  const wait = [retry1Ms, retry2Ms][message.failures] ?? retry3Ms
  const failures = message.failures + 1
  app.db.run(
    `UPDATE messages SET state = 'pending', failures = ?, waits_for_input = 0, error = ?, next_try_at = ?,
       updated_at = ?
     WHERE id = ?`,
    failures,
    error,
    new Date(Date.now() + wait).toISOString(),
    now(),
    message.id,
  )
  dropStaleItems(app, message.id)
  if (failures === FAILURES_BEFORE_NOTIFICATION && !UNTIL_ARRIVAL.includes(message.news)) {
    notifyUser(app, message.id)
  }
  reportChange(app, message)
  app.log('info', 'message.pending', { id: message.id, kind: message.kind, error })
}

/** This send arrived, with a text that calls these tickets urgent. */
function finishSend(app: App, message: MessageRow, urgent: number[]): void {
  finish(app, message, 'sent', null)
  dropToldChanges(app, message, urgent)
}

function finish(app: App, message: MessageRow, state: 'sent' | 'failed' | 'uncertain', error: string | null): void {
  app.db.run(
    'UPDATE messages SET state = ?, waits_for_input = 0, error = ?, updated_at = ? WHERE id = ?',
    state,
    error,
    now(),
    message.id,
  )
  if (state === 'failed') dropStaleItems(app, message.id)
  if (state === 'sent') {
    if (message.has_sign_in_rule || message.news === 'clear') receivedSignInRule(app, message.thread_id!)
    endDeliveryNotifications(app, message.id)
  } else {
    if (message.news === 'starts') for (const start of startsOfMessage(app, message.id)) makeLate(app, start.ticket_id)
    notifyUser(app, message.id)
  }
  reportChange(app, message)
  app.log(state === 'sent' ? 'info' : 'warn', `message.${state}`, {
    id: message.id,
    kind: message.kind,
    ...(error === null ? {} : { error }),
  })
}

/**
 * Once per message, and again after a retry of the user or after the archive closed the notification.
 * A started ticket causes none, because a late start has its own notification.
 */
function notifyUser(app: App, id: number): void {
  const message = messageById(app, id)!
  if (message.state === 'cancelled') return
  const items = itemsOf(app, id).filter((item) => !item.is_followed && !item.is_obsolete)
  if (message.state !== 'uncertain' && items.length > 0 && !items.some(isNews)) return
  const about = { messageId: id, retries: message.retries, projectId: message.project_id, error: message.error! }
  if (message.question_number !== null) {
    const { number, question } = questionByNumber(app, message.question_number)
    notifyNotDelivered(app, { ...about, questionNumber: number, title: `Q-${number} ${question}` })
    return
  }
  const ticket = subjectOf(items)
  if (ticket) notifyNotDelivered(app, { ...about, ticketId: ticket.ticket_id, title: `${ticket.key} ${ticket.title}` })
}

function reportChange(app: App, message: MessageRow): void {
  // All messages that wait for it show its problem.
  if (isWake(message)) reportReceivers(app)
  if (message.question_number !== null) app.db.changed('questions', `Q-${message.question_number}`)
  for (const { ticket_id: id, key } of itemsOf(app, message.id)) reportTicket(app, { id, key })
}

interface ItemRow {
  id: number
  ticket_id: number
  key: string
  title: string
  priority: Priority
  status: Status
  position: number
  parent_key: string | null
  parent_title: string | null
  standing_id: number | null
  standing_version: number | null
  standing_name: string | null
  comment_id: number | null
  is_change: number
  is_moved: number
  is_obsolete: number
  body: string | null
  archived_at: string | null
  /** A started ticket that nobody took yet, in a message about its start. */
  is_followed: number
}

function itemsOf(app: App, messageId: number): ItemRow[] {
  return app.db.all<ItemRow>(
    `SELECT i.id, i.ticket_id, i.comment_id, i.is_change, i.is_moved, i.is_obsolete, p.prefix || '-' || t.number AS key, t.title, t.archived_at,
       t.priority, t.status, t.position, t.standing_id, t.standing_version, ${STANDING_NAME},
       m.news IS 'starts' AND i.ticket_id IN (SELECT ticket_id FROM starts) AS is_followed,
       p.prefix || '-' || parent.number AS parent_key, parent.title AS parent_title, c.body
     FROM message_items i JOIN messages m ON m.id = i.message_id JOIN tickets t ON t.id = i.ticket_id
       JOIN projects p ON p.id = t.project_id
       LEFT JOIN tickets parent ON parent.id = t.parent_id LEFT JOIN comments c ON c.id = i.comment_id
     WHERE i.message_id = ? ORDER BY i.id`,
    messageId,
  )
}

/** Only dispatchers that registered before the sign-in commands need the new rule. */
function needsSignInRule(app: App, message: MessageRow): boolean {
  if (!message.to_dispatcher || isWake(message)) return false
  return app.db.get('SELECT 1 FROM dispatchers WHERE thread_id = ? AND needs_sign_in_rule = 1', message.target) !== undefined
}

function goesToOrchestrator(app: App, message: MessageRow): boolean {
  return !!message.to_dispatcher || message.asker_id === null || isOrchestratorChat(app, message.target!)
}

/** Null if the target is neither a chat nor a dispatcher. */
function endOf(app: App, message: MessageRow): End | null {
  const target = message.target!
  if (message.to_dispatcher) {
    return { receiver: 'dispatcher', full: fullContextOf(app, target), signInRule: needsSignInRule(app, message) }
  }
  if (!goesToOrchestrator(app, message)) return null
  return { receiver: 'chat', offer: app.config.dispatcher === 'offer' && hadNoDispatcher(app, message) }
}

/** Null if its context has space, or if the board emptied it a short time ago. Then the command had little effect. */
function fullContextOf(app: App, threadId: string): Extract<End, { receiver: 'dispatcher' }>['full'] {
  const context = app.t3db.contextOfThread(threadId)
  if (context === null || context.usedTokens < app.config.dispatcherMaxTokens || pauseOf(app, threadId)) return null
  const driver = app.t3db.driverOf(threadId)
  // The next message can say which way the dispatcher has to go.
  return driver === undefined ? null : { tokens: context.usedTokens, renews: renewalCommand(driver) !== null }
}

/** The time since the last renewal of a dispatcher and until the next one. Null if one is possible now. */
export function pauseOf(app: App, threadId: string): { sinceMs: number; leftMs: number } | null {
  const at = lastRenewal(app, threadId)
  if (at === null) return null
  const sinceMs = Math.max(0, Date.now() - Date.parse(at))
  const leftMs = app.config.timing.renewalPauseMs - sinceMs
  return leftMs > 0 ? { sinceMs, leftMs } : null
}

/** For the area of the chat that gets the message. An answer can be about another project than the one of the chat. */
function hadNoDispatcher(app: App, message: MessageRow): boolean {
  const area = app.db.get(
    `SELECT 1 FROM ${AREAS} a WHERE chat = ? AND (? OR project_id = ?) AND NOT EXISTS (SELECT 1 FROM dispatchers d
       WHERE d.project_id = a.project_id AND d.sub_project_id IS a.sub_project_id)`,
    message.target,
    Number(message.kind === 'answer'),
    message.project_id,
  )
  return area !== undefined
}

/** A question can be about another project than the one of the chat. */
function isOrchestratorChat(app: App, threadId: string): boolean {
  return app.db.get(`SELECT 1 FROM ${AREAS} WHERE hidden = 0 AND chat = ?`, threadId) !== undefined
}

/** What a thread is or was if another one gets its answer or the news of its sign-in. */
function roleOf(app: App, threadId: string): 'chat' | 'former-chat' | 'dispatcher' {
  if (isOrchestratorChat(app, threadId)) return 'chat'
  return isDispatcher(app, threadId) ? 'dispatcher' : 'former-chat'
}

function textOf(app: App, message: MessageRow): string {
  if (message.news === 'questions') {
    return questionRequestMessage(app.command, openBlockingKeys(app, message.target!), message.ref)
  }
  // Another text after /compact makes it a normal message.
  if (message.news === 'clear') return message.body === '/clear' ? `/clear ${message.ref}` : message.body!
  if (message.news === 'sign_in') {
    const row = signInOfMessage(app, message.id)!
    const reporter = threadRef(app, row.reporter_id)
    return signInMessage(app.command, row.name, projectLabel(app, row.project_id), reporter.link ?? reporter.id, row.note, message.ref)
  }
  if (message.news === 'sign_in_done') {
    const asker = message.waiter_id === message.target ? null : roleOf(app, message.waiter_id!)
    return signInDoneMessage(app.command, message.body!, asker, endOf(app, message), message.ref)
  }
  const isAlive = message.kind === 'board' && !message.area_deleted
  const label = areaLabel(app, { projectId: message.project_id, name: isAlive ? message.area_name : null })
  // The main orchestrator gets the message, although it is about a sub-project.
  const missing = message.is_for_main && !message.area_deleted ? message.area_name : null
  if (message.news === 'loss') return textOfLoss(app, message, label)
  if (message.news === 'wake') return textOfWake(app, message, label)
  const end = endOf(app, message)
  if (message.question_number !== null) {
    const question = questionByNumber(app, message.question_number)
    const answer = answerOf(question)!
    const asker = roleOf(app, question.thread_id)
    return answerMessage(
      app.command,
      `Q-${question.number}`,
      question.question,
      { text: answer.text, ownWords: answer.option === null, isPassedOn: answer.isPassedOn },
      question.thread_id === message.target ? null : asker,
      end,
      message.ref,
      missing,
    )
  }
  if (message.news === 'token_saver') {
    const level = tokenSaverLevel(app, { projectId: message.project_id, subProjectId: message.sub_project_id })
    return tokenSaverMessage(app.command, { level, isAuto: tokenSaverChoice(app) === 'auto' }, message.ref, end!)
  }
  if (message.news === 'stalls') {
    const dispatcherId = message.to_dispatcher ? message.target : null
    return stallMessage(app.command, stallsOf(app, message.id), Date.now(), message.ref, end!, dispatcherId)
  }
  if (message.news === 'notes') {
    const note = { body: message.body!, fromDispatcher: message.from_dispatcher === 1 }
    return noteMessage(app.command, label, note, message.ref, end!)
  }
  if (message.news === 'role') {
    const role = subProjectById(app, message.sub_project_id!)
    return roleMessage(app.command, label, projectLabel(app, message.project_id), role, message.ref, end!)
  }
  if (message.news === 'sub_project') return textOfSubProject(app, message, end!)
  const items = itemsOf(app, message.id)
  const starts = new Map(startsOfMessage(app, message.id).map((start) => [start.ticket_id, start]))
  const startOf = (ticketId: number): TicketStart | null => {
    const start = message.news === 'starts' ? starts.get(ticketId) : undefined
    return start ? { at: start.due_at, messageNumber: (lastArrival(app, start)?.count ?? 0) + 1 } : null
  }
  const ordered = items
    .filter((item) => item.comment_id === null)
    .sort((a, b) => compareTickets(a, b) || a.ticket_id - b.ticket_id)
  const announced = ordered.filter((item) => !item.is_change)
  const changed = ordered.filter((item) => item.is_change && !announced.some((other) => other.key === item.key))
  const news = {
    urgent: changed.map((item) => ({
      key: item.key,
      title: item.title,
      parent: parentOf(item),
      standing: standingOf(item),
      status: item.status,
    })),
    tickets: announced.map((item) => ({
      key: item.key,
      title: item.title,
      parent: parentOf(item),
      standing: standingOf(item),
      priority: item.priority,
      start: startOf(item.ticket_id),
    })),
    comments: items
      .filter((item) => item.comment_id !== null)
      .map((item) => ({
        key: item.key,
        parent: parentOf(item),
        body: item.body!,
        paths: mediaOf(app, 'comment_id', item.comment_id!).map((file) => mediaPath(app, file)),
      })),
  }
  return boardMessage(app.command, label, news, message.ref, end!, missing)
}

function textOfSubProject(app: App, message: MessageRow, end: End): string {
  const id = message.sub_project_id!
  const { orchestrator, chatStart } = subProjectIn(projectView(app, message.project_id), id)!
  const chat = orchestrator ? { thread: orchestrator.link ?? orchestrator.id } : chatStart === 'starting' ? chatStart : null
  const role = subProjectById(app, id)
  return subProjectMessage(app.command, projectLabel(app, message.project_id), role, chat, message.ref, end)
}

function textOfLoss(app: App, message: MessageRow, label: string): string {
  const { thread_id: id, lost_reason: reason, lost_since: since } = lossOfMessage(app, message)!
  // A handover has no message, because the board itself starts the dispatcher again.
  const loss = { reason: reason as Exclude<typeof reason, 'handed_over' | null>, since, thread: threadRef(app, id).link ?? id }
  return lossMessage(app.command, label, loss, Date.now(), message.ref)
}

function textOfWake(app: App, message: MessageRow, label: string): string {
  const isEmptied = app.db.get(
    "SELECT 1 FROM messages WHERE id = ? - 1 AND news = 'clear' AND project_id = ? AND sub_project_id IS ?",
    message.id,
    message.project_id,
    message.sub_project_id,
  )
  const task = app.t3db.firstTask(message.target!)
  return wakeMessage(app.command, label, message.body as WakeReason, isEmptied !== undefined, task, message.ref)
}

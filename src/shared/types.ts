export const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done'] as const
export type Status = (typeof STATUSES)[number]

export const STATUS_LABELS: Record<Status, string> = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In progress',
  review: 'Review',
  done: 'Done',
}

/** The order is the order of a column. */
export const PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const
export type Priority = (typeof PRIORITIES)[number]

export const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: 'Urgent',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

export const LIMITS = {
  title: 200,
  description: 50_000,
  comment: 50_000,
  question: 1000,
  context: 10_000,
  option: 200,
  answer: 10_000,
  tag: 40,
  tagsPerRequest: 10,
  mediaPerRequest: 20,
  minOptions: 2,
  maxOptions: 4,
  /** Size of a request body. The larger one is for the routes that take a doc or commits. */
  jsonBytes: 1024 * 1024,
  largeJsonBytes: 3 * 1024 * 1024,
  docTitle: 200,
  docBody: 500_000,
  commitsPerRequest: 200,
  /** Of all commits in the request together. */
  filesPerRequest: 5000,
  commitSubject: 500,
  commitPath: 1000,
  lookupFiles: 2000,
  /** Tickets in one answer of GET /api/archive. Fewer mean that it is the last page. */
  archivePage: 50,
  archiveDays: 3650,
} as const

export type Author = 'human' | 'agent'

export interface ProjectIcon {
  kind: string
  name: string
  color: string
}

/** A thread of T3 Code. The link and the title are null until T3 Code was asked for them. */
export interface ThreadRef {
  id: string
  link: string | null
  title: string | null
}

export interface Project {
  id: string
  /** First part of the ticket keys, for example DEMO. */
  prefix: string
  title: string
  /** The title, with the parent folder name if two projects share a title. */
  label: string
  root: string
  icon: ProjectIcon | null
  /**
   * Archived or deleted in T3 Code, but it still has tickets. The board shows it only if one of them is
   * not Done and not archived. The archive always shows it.
   */
  hidden: boolean
  /** The chat that gets new Todo tickets and comments of the user. */
  orchestrator: ThreadRef | null
  lastUsedAt: string | null
  /** The numbers of the columns, so without archived tickets and without sub-tickets. */
  counts: Record<Status, number>
}

export type MediaKind = 'image' | 'video' | 'audio' | 'file'

export interface Media {
  id: string
  /** Name of the uploaded file. */
  name: string
  mime: string
  size: number
  kind: MediaKind
  url: string
  /** JPEG for images and videos. Null until it is ready, or if it cannot be made. */
  previewUrl: string | null
  createdAt: string
  /** Absolute path of the original. Only in agent responses. */
  path?: string
}

export type DeliveryState = 'pending' | 'sending' | 'sent' | 'failed' | 'uncertain' | 'cancelled'

/** Why a pending message waits without an error. */
export type DeliveryReason = 'no_orchestrator' | 'thread_input'

/**
 * The message to a T3 thread that contains this ticket, comment or answer. Close tickets and comments
 * share one message, so they can have the same delivery.
 *
 * POST /api/deliveries/:id/retry works for a failed or uncertain one, and for a pending one with an
 * error or the reason thread_input. A retry of an uncertain one can send the message a second time,
 * so ask the user first. POST /api/deliveries/:id/resolve marks an uncertain one as sent.
 */
export interface Delivery {
  id: number
  state: DeliveryState
  reason: DeliveryReason | null
  /** Also set for a pending delivery that waits for the next try after a failure. */
  error: string | null
}

export interface TicketRef {
  key: string
  title: string
}

export interface Progress {
  done: number
  total: number
}

export interface TicketSummary {
  key: string
  projectId: string
  /** Null for a top-level ticket. */
  parent: TicketRef | null
  /** Sub-tickets in Done, and all of them. Null without sub-tickets. */
  progress: Progress | null
  title: string
  status: Status
  priority: Priority
  /** Ascending order of the tickets with the same priority in a column, over all projects. */
  position: number
  tags: string[]
  createdBy: Author
  commentCount: number
  /** Files of the ticket itself, without the files of its comments. */
  mediaCount: number
  /** First image or video of the ticket. */
  cover: Media | null
  openQuestions: number
  docCount: number
  /** The thread that claimed the ticket. */
  thread: ThreadRef | null
  /**
   * The newest message that tells the orchestrator chat about the ticket. In the other columns than Todo
   * it is null, except while it is uncertain. A message that tells that a ticket in Todo or In progress
   * became urgent also counts while it waits, runs, failed or is uncertain.
   */
  delivery: Delivery | null
  createdAt: string
  updatedAt: string
  statusChangedAt: string
  /** Set for a ticket in the archive. Its status stays. A move or a claim gives a conflict. */
  archivedAt: string | null
  /** When the ticket moves to Todo on its own. Only in Backlog. */
  startAt: string | null
  /** The start time of a ticket in Todo that nobody took in time. */
  lateSince: string | null
}

export interface Comment {
  id: number
  author: Author
  body: string
  threadId: string | null
  media: Media[]
  /** Only for comments of the user. */
  delivery: Delivery | null
  createdAt: string
}

export type QuestionStatus = 'open' | 'answered' | 'withdrawn'

export interface Answer {
  /** Zero-based index in options. Null for the user's own words. */
  option: number | null
  text: string
}

export interface Question {
  /** For example Q-12. */
  key: string
  projectId: string
  ticketKey: string | null
  thread: ThreadRef
  question: string
  context: string
  options: string[]
  /** Zero-based index in options. */
  recommended: number | null
  /** The work of the agent is blocked until the answer. */
  blocking: boolean
  status: QuestionStatus
  answer: Answer | null
  withdrawReason: string | null
  /** Delivery of the answer to the thread. */
  delivery: Delivery | null
  media: Media[]
  createdAt: string
  closedAt: string | null
}

export interface TicketDetail extends TicketSummary {
  description: string
  /** By priority, then in the order of their creation. One in Done counts as medium. */
  subtickets: TicketSummary[]
  media: Media[]
  /** Oldest first. */
  comments: Comment[]
  /** Newest first. */
  questions: Question[]
  /** Oldest first. */
  docs: DocSummary[]
  /** Newest first. */
  commits: Commit[]
}

/** The newest version of a doc. */
export interface DocSummary {
  /** For example D-3. */
  key: string
  ticketKey: string
  title: string
  /** Number of the newest version, from 1. */
  version: number
  author: Author
  createdAt: string
  /** Time of the newest version. */
  updatedAt: string
}

export interface DocVersion {
  version: number
  title: string
  author: Author
  threadId: string | null
  createdAt: string
}

/** GET /api/docs/:key?version=N. The title, the author and the body are those of shownVersion. */
export interface Doc extends DocSummary {
  /** Markdown. */
  body: string
  shownVersion: number
  /** Newest first. */
  versions: DocVersion[]
}

export interface Commit {
  hash: string
  subject: string
  committedAt: string
  fileCount: number
}

export type NotificationKind = 'question' | 'review' | 'delivery_failed'

export interface Notification {
  id: number
  kind: NotificationKind
  projectId: string
  ticketKey: string | null
  questionKey: string | null
  title: string
  body: string
  createdAt: string
  readAt: string | null
}

export interface Counts {
  openQuestions: number
  unreadNotifications: number
}

/** GET /api/state */
export interface BoardState {
  projects: Project[]
  /** All tickets that are not archived, also sub-tickets. The columns show only those without a parent. */
  tickets: TicketSummary[]
  counts: Counts
  maxUploadBytes: number
}

/** GET and PUT /api/settings */
export interface Settings {
  /** Days in Done until a ticket goes to the archive, from 1 to 3650. Null means never. */
  archiveDoneDays: number | null
}

/**
 * GET /api/archive gives TicketSummary[] without sub-tickets, the newest archived first. All filters are optional.
 * It gives LIMITS.archivePage tickets, and "before" gives the ones after that ticket.
 */
export interface ArchiveQuery {
  projectId?: string
  tag?: string
  /** All words must occur in the ticket, its sub-tickets, and their comments, docs and answered questions together. */
  q?: string
  /** Key of the last ticket of the page before. It must still be in the archive. */
  before?: string
}

/** GET /api/projects/:id/threads. The newest 50 threads that can become the orchestrator chat. */
export interface ProjectThread extends ThreadRef {
  status: string
  updatedAt: string
}

/** A device that gets push notifications. */
export interface PushDevice {
  /** SHA-256 of the endpoint in hex. It identifies the device, and a device finds itself with it. */
  endpointHash: string
  label: string
  createdAt: string
  lastSuccessAt: string | null
  lastError: string | null
}

/** GET /api/push */
export interface PushState {
  /** False if the server cannot use its push key. */
  available: boolean
  publicKey: string | null
  subscriptions: PushDevice[]
}

export type ErrorCode =
  | 'bad_request'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  | 'unavailable'
  | 'bad_gateway'
  | 'internal'

export interface ApiError {
  error: { code: ErrorCode; message: string; hint?: string }
}

export type Topic = 'projects' | 'tickets' | 'questions' | 'notifications' | 'settings'

/** Data of the SSE event "change" on GET /api/events. Missing keys mean: load all of that topic. */
export interface ChangeEvent {
  topics: Topic[]
  ticketKeys?: string[]
  questionKeys?: string[]
}

/*
 * Request bodies of the web routes. Each POST, PUT, PATCH and DELETE needs the header X-Kanban: 1.
 * Each POST, PUT and PATCH except POST /api/media needs Content-Type: application/json,
 * also if it has no body.
 */

/** POST /api/tickets */
export interface CreateTicketBody {
  /** UUID, one for each intent. A repeated request returns the first result. */
  clientId: string
  projectId: string
  /** The parent must be in the same project. */
  parentKey?: string
  title: string
  description?: string
  /** Default: todo, or backlog with a start time. */
  status?: Status
  /** ISO 8601 with an offset or Z, in the future. The ticket starts in Backlog, so status must be backlog or missing. */
  startAt?: string
  /** Default: medium. */
  priority?: Priority
  tags?: string[]
  mediaIds?: string[]
}

/** PATCH /api/tickets/:key */
export interface EditTicketBody {
  title?: string
  description?: string
  /** Null makes it a top-level ticket. */
  parentKey?: string | null
  /** Null removes the start time. */
  startAt?: string | null
  priority?: Priority
}

/** POST /api/tickets/:key/move */
export interface MoveTicketBody {
  status: Status
  /**
   * Key of the ticket that comes after it. Null: the end. Missing: the default place. The ticket stays with the
   * tickets of its priority: before one with a higher priority means at their top, before a lower one at their end.
   */
  before?: string | null
}

/** PUT /api/tickets/:key/tags */
export interface SetTagsBody {
  tags: string[]
}

/** POST /api/tickets/:key/comments. It needs a body, media, or both. */
export interface CreateCommentBody {
  clientId: string
  body?: string
  mediaIds?: string[]
}

/** POST /api/tickets/:key/media */
export interface AttachMediaBody {
  mediaIds: string[]
}

/** PUT /api/projects/:id/orchestrator. The result is the Project. Null removes the chat. */
export interface SetOrchestratorBody {
  threadId: string | null
}

/** POST /api/questions/:key/answer. Exactly one of the two. */
export interface AnswerBody {
  /** Zero-based index in options. */
  option?: number
  text?: string
}

/** POST /api/notifications/read. Exactly one of the two. */
export interface ReadNotificationsBody {
  ids?: number[]
  all?: true
}

/** POST /api/push/subscriptions. The result is the PushDevice. */
export interface SubscribeBody {
  endpoint: string
  /** Base64url. */
  keys: { p256dh: string; auth: string }
  label: string
}

/* Bodies and results of the agent routes. */

export interface AgentCreateTicketBody {
  /** The ticket gets the project of the parent. */
  parentKey?: string
  title: string
  description?: string
  /** Default: todo, or backlog with a start time. */
  status?: Status
  /** ISO 8601 with an offset or Z, in the future. The ticket starts in Backlog, so status must be backlog or missing. */
  startAt?: string
  /** Default: medium. */
  priority?: Priority
  tags?: string[]
  mediaIds?: string[]
  claim?: boolean
}

export interface AgentMoveBody {
  status: Status
  comment?: string
  mediaIds?: string[]
}

export interface AskQuestionBody {
  question: string
  options: string[]
  /** Zero-based index in options. */
  recommended?: number
  context?: string
  ticketKey?: string
  blocking?: boolean
  mediaIds?: string[]
}

export interface Tag {
  name: string
  tickets: number
}

export interface AddTagsResult {
  ticket: TicketDetail
  /** Tags that did not exist in the project before. */
  created: string[]
  /** Existing tags with a name close to a created one. */
  similar: Record<string, string[]>
}

export interface AgentContext {
  project: Project
  threadId: string | null
}

export interface RegisterOrchestratorBody {
  /** Take over from the chat that is registered now. */
  replace?: boolean
}

export interface OrchestratorInfo {
  project: Project
  orchestrator: ThreadRef | null
  /** The calling thread is the orchestrator chat. */
  isThisThread: boolean
}

export type AgentState =
  | 'starting'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'rolled_back'

/** A thread that the orchestrator chat or one of its agents started. */
export interface Agent {
  threadId: string
  title: string
  /** The agent that started it. Null if the orchestrator chat did. */
  parent: { threadId: string; title: string } | null
  model: string | null
  state: AgentState
  /** Why it waits. Only in the state waiting. */
  waitsFor: 'user' | 'limit' | 'background' | 'agents' | null
  /** It ended its turn to wait for a background task, and the task is gone. Only in the state completed. */
  lostTask: boolean
  /** Also of the agents below it. */
  lastActivityAt: string
  /** Null if T3 Code does not tell it. compactAt is the size at which the provider compacts the context. */
  context: { usedTokens: number; maxTokens: number; compactAt: number | null } | null
  /** Null if the provider does not tell it. */
  cacheExpiresAt: string | null
  cacheWarm: boolean | null
}

/** GET /agent/agents. The ones at work first, then the ones that ended in the last 24 hours. */
export interface AgentList {
  orchestrator: ThreadRef | null
  agents: Agent[]
  /** Ended agents that are not in the list. 0 with all=1. */
  more: number
}

/** POST /agent/tickets/:key/docs */
export interface CreateDocBody {
  title: string
  body: string
}

/** PUT /agent/docs/:key */
export interface UpdateDocBody {
  title?: string
  body?: string
}

export interface UpdateDocResult {
  doc: Doc
  /** False if the title and the body were the same, so that there is no new version. */
  changed: boolean
}

export interface NewCommit {
  hash: string
  patchId: string | null
  subject: string
  committedAt: string
  files: string[]
}

/** POST /agent/tickets/:key/commits */
export interface AddCommitsBody {
  commits: NewCommit[]
}

export interface AddCommitsResult {
  added: number
  /** Took the place of a commit with the same patch id, for example after a rebase. */
  replaced: number
  known: number
}

/** POST /agent/lookup. The path is relative to the top folder of the repo. Empty means the whole repo. */
export type LookupBody = { path: string } | { hash: string; patchId: string | null; files: string[] }

/** How the tickets were found: by the hash, by the same patch id, or by the changed files. */
export type LookupMatch = 'commit' | 'patch' | 'path'

export interface LookupTicket {
  key: string
  title: string
  parent: TicketRef | null
  status: Status
  archived: boolean
  /** Only the matching ones, newest first. */
  commits: Commit[]
  docs: DocSummary[]
  /** Only answered ones. */
  questions: Question[]
}

export interface LookupResult {
  match: LookupMatch
  tickets: LookupTicket[]
}

export interface SearchHit {
  kind: 'ticket' | 'comment' | 'doc' | 'question'
  /** For example DEMO-12, D-3 or Q-4. A comment has the key of its ticket. */
  key: string
  ticketKey: string | null
  /** The parent of the ticket of the hit. */
  parentKey: string | null
  /** A comment has the title of its ticket. */
  title: string
  /** The text around the first word, on one line. */
  snippet: string
  at: string
  /** The ticket is in the archive. */
  archived: boolean
}

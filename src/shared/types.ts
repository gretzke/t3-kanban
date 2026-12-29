export const STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'done'] as const
export type Status = (typeof STATUSES)[number]

export const STATUS_LABELS: Record<Status, string> = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In progress',
  review: 'Review',
  done: 'Done',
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
  /** Archived or deleted in T3 Code, but it still has open tickets. */
  hidden: boolean
  /** The chat that gets new Todo tickets and comments of the user. */
  orchestrator: ThreadRef | null
  lastUsedAt: string | null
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

export interface TicketSummary {
  key: string
  projectId: string
  title: string
  status: Status
  /** Ascending order in a column, over all projects. */
  position: number
  tags: string[]
  createdBy: Author
  commentCount: number
  /** Files of the ticket itself, without the files of its comments. */
  mediaCount: number
  /** First image or video of the ticket. */
  cover: Media | null
  openQuestions: number
  /** The thread that claimed the ticket. */
  thread: ThreadRef | null
  /**
   * The newest message that tells the orchestrator chat about the ticket. In the other columns than Todo
   * it is null, except while it is uncertain.
   */
  delivery: Delivery | null
  createdAt: string
  updatedAt: string
  statusChangedAt: string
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
  media: Media[]
  /** Oldest first. */
  comments: Comment[]
  /** Newest first. */
  questions: Question[]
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
  /** Open questions, plus answered ones whose answer has a delivery error. */
  openQuestions: number
  unreadNotifications: number
}

/** GET /api/state */
export interface BoardState {
  projects: Project[]
  /** All tickets, but only the 30 newest Done tickets per project. */
  tickets: TicketSummary[]
  counts: Counts
  maxUploadBytes: number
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

export type Topic = 'projects' | 'tickets' | 'questions' | 'notifications'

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
  title: string
  description?: string
  /** Default: todo. */
  status?: Status
  tags?: string[]
  mediaIds?: string[]
}

/** PATCH /api/tickets/:key */
export interface EditTicketBody {
  title?: string
  description?: string
}

/** POST /api/tickets/:key/move */
export interface MoveTicketBody {
  status: Status
  /** Key of the ticket that comes after it. Null: the end of the column. Missing: the default place. */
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
  title: string
  description?: string
  status?: Status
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

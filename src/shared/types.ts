import type { AppearanceChoice, BoardTheme, ThemeChoice } from './theme.ts'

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
  signInName: 40,
  signInNote: 500,
  signIns: 10,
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
  /** The newest ones in the list of the user. */
  notifications: 200,
  standingName: 100,
  instructions: 20_000,
  checkScript: 100_000,
  checkRepos: 20,
  permissions: 50,
  permission: 300,
  workerCommand: 40,
  workerArgument: 2000,
  env: 20,
  envValue: 2000,
  intervalMinutes: 10_080,
  startsPerDay: 500,
  checkLimitMinutes: 10,
  workerLimitMinutes: 120,
  endMinutes: 525_600,
  /** More than a ticket can have, because the form lets the user add more. */
  draftTags: 1000,
  draftFiles: 1000,
  subProjectName: 60,
  responsibility: 5000,
  folders: 50,
  folder: 1000,
  /** Subfolders in one answer of GET /api/projects/:id/folders. */
  listedFolders: 500,
  /** For each project. */
  subProjects: 20,
} as const

/** For the fields that a new standing task does not name. The config has the others. */
export const STANDING_DEFAULTS = {
  intervalMinutes: 15,
  maxStartsPerDay: 20,
  checkLimitMinutes: 2,
  workerLimitMinutes: 30,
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

/** A sign-in that ended. The user is asked once for all projects. */
export interface SignIn {
  name: string
  askedAt: string
  /** The thread with the dialog. Null if the board asks. */
  asker: ThreadRef | null
  /** The calling thread is the asker. */
  isThisThread: boolean
  /** The label of the project that noticed it. */
  project: string
  note: string
  /** The threads that wait for a message, without the asker. */
  waiting: number
}

export interface SignInReport {
  name: string
  /** The caller opens the dialog, or it waits for a message. */
  role: 'ask' | 'wait'
  /** False if the user was asked before this call. */
  isNew: boolean
  askedAt: string
  /** The thread with the dialog. Null if the board asks. */
  asker: ThreadRef | null
  /** What the caller does now. */
  instructions: string
}

export interface SignInDone {
  name: string
  /** The threads that waited, without the caller. */
  told: number
}

/** Who gets the messages of the main part of a project or of a sub-project. */
export interface OrchestratorState {
  /** The chat that gets new Todo tickets and comments of the user. Null also if it does not count now. */
  orchestrator: ThreadRef | null
  /** The registered chat while it does not count: settled in T3 Code, or archived or deleted (gone). */
  inactiveOrchestrator: (ThreadRef & { reason: 'settled' | 'gone' }) | null
  /**
   * The agent below that chat that gets its work messages. While it is lost, or after it handed over, the board
   * keeps them. POST /api/projects/:id/dispatcher/repair starts a lost one again.
   */
  dispatcher: (ThreadRef & { lost: DispatcherLoss | null; hasHandedOver?: true }) | null
  /** A chat that the user or an agent ordered. failed until the next order, a chosen chat, or 24 hours. */
  chatStart: 'starting' | 'failed' | null
}

/** A part of a project with its own orchestrator chat. Without one the main orchestrator gets its messages. */
export interface SubProject extends OrchestratorState {
  id: number
  name: string
  /** Empty if only the folders say it. */
  responsibility: string
  /** Relative to the project folder, for example apps/web. */
  folders: string[]
  /** As Project.counts, only of its tickets. */
  counts: Record<Status, number>
}

export interface SubProjectRef {
  id: number
  name: string
}

/** The fields of OrchestratorState are those of the main part, which has the tickets without a sub-project. */
export interface Project extends OrchestratorState {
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
  lastUsedAt: string | null
  /** The numbers of the columns, so without archived tickets and without sub-tickets. With those of the sub-projects. */
  counts: Record<Status, number>
  /** By name. */
  subProjects: SubProject[]
}

export interface DispatcherLoss {
  /** failed only if the board could not start it again. */
  reason: 'gone' | 'failed' | 'stalled'
  since: string
  /** The user ordered a start, and it can still work. */
  isRepairing: boolean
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
export type DeliveryReason = 'no_orchestrator' | 'no_dispatcher' | 'thread_input'

/**
 * The message to a T3 thread that contains this ticket, comment or answer. Close tickets and comments
 * share one message, so they can have the same delivery.
 *
 * POST /api/deliveries/:id/retry works for a failed or uncertain one, and for a pending one with an
 * error or the reason thread_input. A retry of an uncertain one can send the message a second time,
 * so ask the user first. POST /api/deliveries/:id/resolve marks an uncertain one as sent.
 * POST /api/deliveries/:id/repair starts the lost dispatcher that the message waits for.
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
  /** Null for the main part. A sub-ticket always has the one of its parent. */
  subProject: SubProjectRef | null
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
  /** The standing task whose worker made the ticket. The name is the one of that version. */
  standing: { key: string; name: string; version: number } | null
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
  /** The user answered in a dialog of the orchestrator chat. */
  isPassedOn: boolean
  /** Zero-based index in options. Null for the user's own words. */
  option: number | null
  text: string
}

export interface Question {
  /** For example Q-12. */
  key: string
  projectId: string
  ticketKey: string | null
  /** Of its ticket. Without a ticket the one whose chat or dispatcher asked, also a former one. Null for the main part. */
  subProject: SubProjectRef | null
  /** Null for a question of a standing task or of the board itself. */
  thread: ThreadRef | null
  /** The standing task whose worker asked. Its next worker gets the answer. */
  standing: { key: string; name: string } | null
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

export interface AskedQuestion extends Question {
  instructions: string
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

/* Standing tasks: a check that runs at an interval, and a worker that handles its news. */

export type StandingState = 'draft' | 'active' | 'paused' | 'ended'

/** What the user approves. */
export interface StandingContent {
  name: string
  /** Markdown. The only instructions of the worker. */
  instructions: string
  /** Permission rules of Claude Code, for example "Bash(gh pr merge * --repo acme/shop *)". */
  permissions: string[]
  check: StandingCheck
  intervalMinutes: number
  /** Program and arguments. {model}, {tools}, {settings} and {schema} are replaced at each start. */
  workerCommand: string[]
  /** Of the check and of the worker. */
  env: Record<string, string>
  model: string
  maxStartsPerDay: number
  checkLimitMinutes: number
  workerLimitMinutes: number
  end: StandingEnd | null
}

/** When a task ends by itself. The minutes count from the start of the user. */
export type StandingEnd = { kind: 'after'; minutes: number } | { kind: 'at'; at: string }

export type StandingCheck = { kind: 'script'; script: string } | PrCheck

export const PR_EVENTS = ['approval', 'comments', 'checks', 'conflict', 'closed'] as const
export type PrEvent = (typeof PR_EVENTS)[number]

/** For the output and the state of each check. The runner sets them, and the built-in check stays below them. */
export const CHECK_LIMITS = { outputBytes: 100 * 1024, stateBytes: 1024 * 1024 } as const

/** The built-in check for the open pull requests on GitHub. It has at least one repository or an author. */
export interface PrCheck {
  kind: 'prs'
  /** For example acme/shop. */
  repos: string[]
  /** A login, @me, or app/<name>. */
  author: string | null
  events: PrEvent[]
  /** Reviews, comments and threads of bots count too. */
  withBots: boolean
}

/** Of input, without the part that came from the cache. */
export interface Tokens {
  input: number
  cached: number
  output: number
}

/** login is the first try before the one retry, and limited stopped at a usage limit. Both do not count as a start. */
export type StandingOutcome = 'nothing' | 'done' | 'ticket' | 'question' | 'failed' | 'stopped' | 'limited' | 'login'

export interface StandingRun {
  id: number
  kind: 'check' | 'worker'
  version: number
  startedAt: string
  endedAt: string | null
  /** Null while it runs. */
  outcome: StandingOutcome | null
  log: string
  error: string | null
  /** Tool calls of the worker that its permissions did not allow. */
  denied: string[]
  ticketKey: string | null
  questionKey: string | null
  tokens: Tokens | null
}

export interface StandingSummary {
  /** For example S-3. */
  key: string
  projectId: string
  name: string
  state: StandingState
  pausedBy: 'human' | 'agent' | 'board' | null
  /** Null for a pause that somebody ordered. */
  pauseReason: 'change' | 'failures' | null
  /** Checks go on, and the worker starts at this time. */
  heldUntil: string | null
  heldBy: Author | null
  /** The newest version waits for the start of the user. */
  needsApproval: boolean
  version: number
  approvedVersion: number | null
  intervalMinutes: number
  running: 'check' | 'worker' | null
  /** Why an active task does not run a worker, although there can be news. */
  waitsFor: 'usage_limit' | 'daily_limit' | null
  lastCheckAt: string | null
  /** Null if the task is not active, or if its end comes before the next check. */
  nextCheckAt: string | null
  /** The end that the last start of the user set, also of a task that ended. Null without an end. */
  endsAt: string | null
  /** Active, and the end has passed. Only a last worker is left. */
  isEnding: boolean
  endedByTime: boolean
  /** The last failure. Null after a good run. */
  error: string | null
  /** The newest 3, without the outcome nothing. */
  lastRuns: StandingRun[]
  /** Of the last 7 days. */
  tokens: Tokens
  createdAt: string
  updatedAt: string
}

export interface StandingDetail extends StandingSummary {
  content: StandingContent
  /** The approved version, if it is not the newest one. Its content shows what changed. */
  approved: { version: number; content: StandingContent } | null
  /** Set only for ?version=N. That content, and whether the user approved it. */
  shown: { version: number; content: StandingContent; approvedAt: string | null } | null
  author: Author
  thread: ThreadRef | null
  /** The newest 50. */
  runs: StandingRun[]
}

/** What the form for a new ticket holds. It can be incomplete. */
export interface DraftContent {
  title: string
  description: string
  /** Empty if none is chosen. */
  projectId: string
  /** Missing for the main part. It can name a sub-project that was deleted. */
  subProjectId?: number
  parentKey: string | null
  status: Status
  priority: Priority
  /** The text of the date field, in the local time of the device: empty or 2030-01-04T09:00. */
  startInput: string
  tags: string[]
  /** The unfinished text of the tag field. */
  tagInput: string
}

/** GET /api/drafts gives all, the last changed first. Only the user has drafts. No agent route shows them. */
export interface Draft extends DraftContent {
  /** UUID, chosen by the browser. */
  id: string
  /** It grows with each stored change. */
  version: number
  files: Media[]
  updatedAt: string
}

export type NotificationKind = 'question' | 'review' | 'delivery_failed'

export interface Notification {
  id: number
  kind: NotificationKind
  projectId: string
  /** The one of its question or its ticket. Null for the main part, and for a standing task. */
  subProject: SubProjectRef | null
  ticketKey: string | null
  questionKey: string | null
  standingKey: string | null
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
  /** All that did not end. */
  standing: StandingSummary[]
  counts: Counts
  maxUploadBytes: number
  theme: BoardTheme
}

export const TOKEN_SAVER_CHOICES = ['off', 'on', 'auto'] as const
export type TokenSaverChoice = (typeof TOKEN_SAVER_CHOICES)[number]

export type TokenSaverLevel = 'off' | 'on' | 'urgent'

export interface TokenSaverAuto {
  aheadOn: number
  aheadOff: number
  urgentLeft: number
}

export interface AccountLimit {
  id: string
  name: string
  status: 'ok' | 'missing' | 'none'
  used: number | null
  elapsed: number | null
  left: number | null
  resetsAt: string | null
  checkedAt: string | null
}

export interface TokenSaverState {
  isOn: boolean
  accounts: AccountLimit[]
}

/** GET /agent/token-saver. */
export interface TokenSaver extends TokenSaverState {
  choice: TokenSaverChoice
  level: TokenSaverLevel
  notice: string | null
  rules: string[]
}

/** GET and PUT /api/settings. A PUT with some of the values changes only these. */
export interface Settings {
  /** Days in Done until a ticket goes to the archive, from 1 to 3650. Null means never. */
  archiveDoneDays: number | null
  theme: ThemeChoice
  appearance: AppearanceChoice
  tokenSaver: TokenSaverChoice
  tokenSaverAuto: TokenSaverAuto
}

export type SettingsView = Settings & { tokenSaverState: TokenSaverState }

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

/** POST /api/push/check */
export interface PushCheck {
  /** The server reaches the push service of Chromium. */
  reachable: boolean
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
  /** The draft changed, was deleted or became a ticket. */
  | 'draft_conflict'
  | 'too_large'
  | 'unavailable'
  | 'internal'

export interface ApiError {
  error: { code: ErrorCode; message: string; hint?: string }
}

export type Topic = 'projects' | 'tickets' | 'questions' | 'notifications' | 'settings' | 'standing' | 'theme' | 'drafts'

/** Data of the SSE event "change" on GET /api/events. Missing keys mean: load all of that topic. */
export interface ChangeEvent {
  topics: Topic[]
  ticketKeys?: string[]
  questionKeys?: string[]
  standingKeys?: string[]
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
  /** Missing for the main part. A sub-ticket has the one of its parent. */
  subProjectId?: number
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
  /** The draft that becomes the ticket. It disappears together with the creation. */
  draft?: { id: string; version: number }
}

/** POST /api/projects/:id/sub-projects */
export interface CreateSubProjectBody {
  /** UUID, one for each intent. A repeated request returns the first result. */
  clientId: string
  name: string
  /** The text or a folder is necessary. */
  responsibility?: string
  /** Relative to the project folder. */
  folders?: string[]
  /** Default: new. The board starts the chat and registers it. Null: no chat, so the main orchestrator gets the tickets. */
  chat?: 'new' | { threadId: string } | null
}

/** PATCH /api/sub-projects/:id */
export interface EditSubProjectBody {
  name?: string
  responsibility?: string
  /** The whole list. */
  folders?: string[]
}

/** GET /api/projects/:id/folders?path=. The direct subfolders by name, without hidden ones. An empty path is the project folder. */
export interface FolderList {
  path: string
  /** Relative to the project folder, for example apps/web. */
  folders: string[]
}

/** PUT /api/drafts/:id. The answer has version 0 and no files if the files are gone and nothing else is in the draft. */
export interface SaveDraftBody extends DraftContent {
  /** The version that the browser knows. 0 for a new draft. */
  baseVersion: number
  /** UUID of the form that writes. */
  writer: string
  /** Grows with each request of the form, so that a late one cannot replace newer text. */
  seq: number
  mediaIds: string[]
}

/** PATCH /api/tickets/:key */
export interface EditTicketBody {
  title?: string
  description?: string
  /** Null makes it a top-level ticket. */
  parentKey?: string | null
  /** Null is the main part of the project. Not for a sub-ticket, because it always has the one of its parent. */
  subProjectId?: number | null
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

/** POST /agent/standing. The missing fields get the defaults of the board. The board stores the script itself. */
export interface StandingBody extends Partial<StandingContent> {
  name: string
  instructions: string
  check: StandingCheck
}

/** PATCH /api/standing/:key and /agent/standing/:key. An env replaces the values that were given before. */
export interface EditStandingBody extends Partial<StandingContent> {
  /** The version that the change starts from. A newer one gives a conflict. */
  baseVersion?: number
}

/** POST /api/standing/:key/start. The version that the user saw. */
export interface StartStandingBody {
  version: number
  /** The page shows the end of a task. A version with an end needs it. */
  showsEnd?: boolean
}

/** POST /api/standing/:key/pause and /agent/standing/:key/pause */
export interface PauseStandingBody {
  /** ISO 8601 with an offset or Z, in the future. Until then checks go on, and no worker starts. */
  until?: string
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
  /** Take over from the chat that is registered now. Not necessary if that one is settled, archived or deleted. */
  replace?: boolean
  /** The user said in this chat that it is the orchestrator now. Only the registered chat itself needs no such word. */
  userAsked?: boolean
  /** Name of the sub-project. Missing or null for the main part. A new name creates it, and then it needs the text or a folder. */
  subProject?: string | null
  responsibility?: string
  folders?: string[]
}

export interface OrchestratorInfo {
  project: Project
  /** The part of the project that the other fields are about. Null for the main part. */
  subProject: SubProject | null
  orchestrator: ThreadRef | null
  /** The calling thread is the registered chat, also while it does not count. */
  isThisThread: boolean
}

export interface RegisterDispatcherBody {
  /** Take over from a dispatcher that is not lost and did not hand over. */
  replace?: boolean
}

/** POST /agent/dispatcher/messages */
export interface SendNoteBody {
  body: string
}

/** A message of the orchestrator chat to the dispatcher. */
export interface DispatcherNote {
  body: string
  createdAt: string
  state: DeliveryState
  /** Null until it is certain that it arrived. */
  arrivedAt: string | null
}

export interface DispatcherInfo {
  project: Project
  /** The part of the project that the other fields are about. Null for the main part. */
  subProject: SubProject | null
  /** The calling thread is the dispatcher. */
  isThisThread: boolean
  /** When the dispatcher handed over. The board keeps the messages until the next one registers. */
  handedOverAt: string | null
  /** The newest 10, oldest first. A new dispatcher learns from them what the chat told the one before. */
  messages: DispatcherNote[]
}

/** POST /agent/dispatcher/hand-over, for a renewal in the same thread and for a handover. */
export interface HandOverInfo extends DispatcherInfo {
  /** How the dispatcher ends its turn now. */
  instructions: string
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
  /** The agent that started it. Null if the orchestrator chat, a dispatcher or a buffer did. */
  parent: { threadId: string; title: string } | null
  /** It gets the messages of the board. */
  isDispatcher: boolean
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

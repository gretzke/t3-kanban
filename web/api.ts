import type {
  StandingDetail,
  EditStandingBody,
  ProjectThread,
  CreateSubProjectBody,
  EditSubProjectBody,
  SubProject,
  Project,
  FolderList,
  ArchiveQuery,
  Settings,
  SettingsView,
  TicketSummary,
  BoardState,
  Doc,
  Media,
  Notification,
  Question,
  TicketDetail,
  CreateTicketBody,
  CreateCommentBody,
  EditTicketBody,
  MoveTicketBody,
  AnswerBody,
  ApiError,
  Draft,
  ErrorCode,
  SaveDraftBody,
  PushCheck,
  PushDevice,
  PushState,
  SubscribeBody,
} from '../src/shared/types.ts'

export class Failure extends Error {
  status: number
  code: ErrorCode | undefined
  reason: string
  constructor(status: number, body?: ApiError) {
    super([body?.error?.message || 'Request failed (' + status + ')', body?.error?.hint].filter(Boolean).join(' '))
    this.status = status
    this.code = body?.error?.code
    this.reason = body?.error?.message || this.message
  }
}

export const UNREACHABLE = "Can't reach the board"

/** No answer arrived. The server can still have done the work, so it is no Failure. */
export class Unreachable extends Error {
  constructor(cause: unknown) {
    super(UNREACHABLE, { cause })
  }
}

/** Browsers refuse a larger body in a request that outlives its page. */
const KEEPALIVE_BYTES = 60_000
/** The form for a new ticket and the recovery of a page wait for these requests. One without an end would block them. */
const LIMIT_MS = 30_000

interface RequestOptions {
  outlivesPage?: boolean
  hasLimit?: boolean
}

async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  { outlivesPage = false, hasLimit = outlivesPage }: RequestOptions = {},
): Promise<T> {
  const text = JSON.stringify(body)
  const response = await fetch('/api/' + path, {
    method,
    headers: method === 'GET' ? {} : { 'X-Kanban': '1', 'Content-Type': 'application/json' },
    body: text,
    keepalive: outlivesPage && new TextEncoder().encode(text ?? '').length < KEEPALIVE_BYTES,
    signal: hasLimit ? AbortSignal.timeout(LIMIT_MS) : null,
  }).catch((error) => {
    throw new Unreachable(error)
  })
  if (!response.ok) throw new Failure(response.status, await response.json().catch(() => undefined))
  if (response.status === 204) return undefined as T
  return response.json().catch((error) => {
    // An answer arrived, but it is not JSON.
    throw error instanceof SyntaxError ? error : new Unreachable(error)
  })
}

const load = <T>(path: string) => request<T>(path, 'GET', undefined, { hasLimit: true })

export const api = {
  standing: (key: string) => load<StandingDetail>('standing/' + key),
  editStanding: (key: string, body: EditStandingBody) => request<StandingDetail>('standing/' + key, 'PATCH', body),
  startStanding: (key: string, version: number) =>
    request<StandingDetail>('standing/' + key + '/start', 'POST', { version, showsEnd: true }),
  standingAction: (key: string, action: 'run' | 'pause' | 'end', until?: string) =>
    request<StandingDetail>('standing/' + key + '/' + action, 'POST', { until }),
  drafts: () => load<Draft[]>('drafts'),
  draft: (id: string) => load<Draft>('drafts/' + encodeURIComponent(id)),
  saveDraft: (id: string, body: SaveDraftBody) =>
    request<Draft>('drafts/' + encodeURIComponent(id), 'PUT', body, { outlivesPage: true }),
  deleteDraft: (id: string, version: number, writer: string, seq: number) =>
    request<void>(
      'drafts/' + encodeURIComponent(id) + '?version=' + version + '&writer=' + writer + '&seq=' + seq,
      'DELETE',
      undefined,
      { outlivesPage: true },
    ),
  state: () => load<BoardState>('state'),
  archive: (query: ArchiveQuery) =>
    load<TicketSummary[]>('archive?' + new URLSearchParams(query as Record<string, string>)),
  archiveTicket: (key: string, action: 'archive' | 'restore') =>
    request<TicketDetail>('tickets/' + key + '/' + action, 'POST', {}),
  settings: () => load<SettingsView>('settings'),
  saveSettings: (settings: Partial<Settings>) => request<SettingsView>('settings', 'PUT', settings),
  doc: (key: string, version: string | null) =>
    load<Doc>('docs/' + key + (version === null ? '' : '?version=' + encodeURIComponent(version))),
  deleteDoc: (key: string) => request('docs/' + key, 'DELETE'),
  ticket: (key: string) => load<TicketDetail>('tickets/' + key),
  questions: () => load<Question[]>('questions'),
  question: (key: string) => load<Question>('questions/' + key),
  notifications: () => load<Notification[]>('notifications'),
  read: (id?: number) => request('notifications/read', 'POST', id ? { ids: [id] } : { all: true }),
  clear: (id?: number) => request('notifications' + (id ? '/' + id : ''), 'DELETE'),
  push: () => load<PushState>('push'),
  checkPush: () => request<PushCheck>('push/check', 'POST', undefined, { hasLimit: true }).catch(() => ({ reachable: false })),
  subscribe: (body: SubscribeBody) => request<PushDevice>('push/subscriptions', 'POST', body),
  unsubscribe: (hash: string) => request('push/subscriptions/' + hash, 'DELETE'),
  create: (body: CreateTicketBody) => request<TicketDetail>('tickets', 'POST', body, { hasLimit: !!body.draft }),
  edit: (key: string, body: EditTicketBody) => request<TicketDetail>('tickets/' + key, 'PATCH', body),
  tags: (key: string, tags: string[]) => request<TicketDetail>('tickets/' + key + '/tags', 'PUT', { tags }),
  move: (key: string, body: MoveTicketBody) => request<TicketDetail>('tickets/' + key + '/move', 'POST', body),
  threads: (id: string, part?: number) =>
    request<ProjectThread[]>('projects/' + encodeURIComponent(id) + '/threads' + (part ? '?subProjectId=' + part : '')),
  folders: (id: string, path: string) =>
    request<FolderList>('projects/' + encodeURIComponent(id) + '/folders?path=' + encodeURIComponent(path)),
  createPart: (id: string, body: CreateSubProjectBody) =>
    request<SubProject>('projects/' + encodeURIComponent(id) + '/sub-projects', 'POST', body, { hasLimit: true }),
  editPart: (id: number, body: EditSubProjectBody) => request<SubProject>('sub-projects/' + id, 'PATCH', body),
  deletePart: (id: number) => request<void>('sub-projects/' + id, 'DELETE'),
  opened: (id: string) => request<void>('projects/' + encodeURIComponent(id) + '/opened', 'POST', {}),
  orchestrator: (id: string, threadId: string | null, subProjectId?: number) =>
    request<Project>('projects/' + encodeURIComponent(id) + '/orchestrator', 'PUT', { threadId, subProjectId }),
  startChat: (id: string, subProjectId?: number) =>
    request<Project>('projects/' + encodeURIComponent(id) + '/orchestrator/start', 'POST', { subProjectId }, { hasLimit: true }),
  repairDispatcher: (id: string, subProjectId?: number) =>
    request<Project>('projects/' + encodeURIComponent(id) + '/dispatcher/repair', 'POST', { subProjectId }),
  attach: (key: string, mediaIds: string[]) => request('tickets/' + key + '/media', 'POST', { mediaIds }),
  comment: (key: string, body: CreateCommentBody) => request('tickets/' + key + '/comments', 'POST', body),
  answer: (key: string, body: AnswerBody) => request<Question>('questions/' + key + '/answer', 'POST', body),
  delivery: (id: number, action: 'retry' | 'resolve' | 'repair') => request('deliveries/' + id + '/' + action, 'POST', {}),
  remove: (
    kind: 'tickets' | 'questions',
    key: string,
    { force = false, subtickets = [] }: { force?: boolean; subtickets?: string[] } = {},
  ) => {
    const params = new URLSearchParams()
    if (subtickets.length) params.set('subtickets', subtickets.join())
    if (force) params.set('force', '1')
    return request(kind + '/' + key + (params.size ? '?' + params : ''), 'DELETE')
  },
  events: () => new EventSource('/api/events'),
  async preview(id: string) {
    const url = '/media/' + encodeURIComponent(id) + '/preview'
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(3000) }).catch(
      () => null,
    )
    return response?.ok ? url : null
  },
  upload(file: File, progress: (value: number) => void, signal: AbortSignal) {
    return new Promise<Media>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/media')
      xhr.setRequestHeader('X-Kanban', '1')
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name))
      xhr.responseType = 'json'
      xhr.upload.onprogress = (e) => progress(Math.round((100 * e.loaded) / (e.total || file.size)))
      xhr.onerror = xhr.onabort = () => reject(new Error('Upload interrupted'))
      xhr.onload = () => (xhr.status === 201 ? resolve(xhr.response) : reject(new Failure(xhr.status, xhr.response)))
      signal.addEventListener('abort', () => xhr.abort(), { once: true })
      xhr.send(file)
    })
  },
}

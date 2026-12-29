import type {
  Delivery,
  Project,
  TicketSummary,
  BoardState,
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
} from '../src/shared/types.ts'

// The current server omits these fields until it supports project chats.
interface ThreadRef {
  id: string
  link: string | null
  title: string | null
}
export interface ProjectThread extends ThreadRef {
  status: string
  updatedAt: string
}
export type Message = Delivery & { reason?: 'no_orchestrator' | 'thread_input' | null }
export const orchestrator = (p: Project) => (p as Project & { orchestrator?: ThreadRef | null }).orchestrator
export const delivery = (t: TicketSummary) => (t as TicketSummary & { delivery?: Message | null }).delivery
export const threadTitle = (t: TicketSummary) => (t.thread as ThreadRef | null)?.title

export class Failure extends Error {
  status: number
  constructor(status: number, body?: ApiError) {
    super([body?.error?.message || 'Request failed (' + status + ')', body?.error?.hint].filter(Boolean).join(' '))
    this.status = status
  }
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api/' + path, {
    method,
    headers: method === 'GET' ? {} : { 'X-Kanban': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Failure(response.status, await response.json().catch(() => undefined))
  return response.status === 204 ? (undefined as T) : response.json()
}

export const api = {
  state: () => request<BoardState>('state'),
  ticket: (key: string) => request<TicketDetail>('tickets/' + key),
  questions: () => request<Question[]>('questions'),
  question: (key: string) => request<Question>('questions/' + key),
  notifications: () => request<Notification[]>('notifications'),
  read: (id?: number) => request('notifications/read', 'POST', id ? { ids: [id] } : { all: true }),
  clear: (id?: number) => request('notifications' + (id ? '/' + id : ''), 'DELETE'),
  create: (body: CreateTicketBody) => request<TicketDetail>('tickets', 'POST', body),
  edit: (key: string, body: EditTicketBody) => request('tickets/' + key, 'PATCH', body),
  tags: (key: string, tags: string[]) => request('tickets/' + key + '/tags', 'PUT', { tags }),
  move: (key: string, body: MoveTicketBody) => request('tickets/' + key + '/move', 'POST', body),
  threads: (id: string) => request<ProjectThread[]>('projects/' + encodeURIComponent(id) + '/threads'),
  orchestrator: (id: string, threadId: string | null) =>
    request('projects/' + encodeURIComponent(id) + '/orchestrator', 'PUT', { threadId }),
  attach: (key: string, mediaIds: string[]) => request('tickets/' + key + '/media', 'POST', { mediaIds }),
  comment: (key: string, body: CreateCommentBody) => request('tickets/' + key + '/comments', 'POST', body),
  answer: (key: string, body: AnswerBody) => request('questions/' + key + '/answer', 'POST', body),
  delivery: (id: number, action: 'retry' | 'resolve') => request('deliveries/' + id + '/' + action, 'POST', {}),
  remove: (kind: 'tickets' | 'questions', key: string, force = false) =>
    request(kind + '/' + key + (force ? '?force=1' : ''), 'DELETE'),
  events: () => new EventSource('/api/events'),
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

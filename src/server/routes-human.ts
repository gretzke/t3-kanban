import { LIMITS, type QuestionStatus } from '../shared/types.ts'
import { HUMAN, type App } from './app.ts'
import { badRequest, notFound } from './errors.ts'
import type { Events } from './events.ts'
import { created, noContent, ok, route, type Call, type Route } from './http.ts'
import {
  clientIdField,
  lineField,
  listField,
  mediaIdsField,
  optionalIndex,
  optionalText,
  requiredText,
  statusValue,
  textField,
  type Fields,
} from './input.ts'
import { deleteMedia, sendMedia, sendPreview, uploadMedia } from './media.ts'
import {
  deleteAllNotifications,
  deleteNotification,
  listNotifications,
  readNotifications,
} from './notifications.ts'
import { projectThreads, setOrchestrator } from './orchestrator.ts'
import { resolveDelivery, retryDelivery } from './outbox.ts'
import { answerQuestion, deleteQuestion, getQuestion, listQuestions } from './questions.ts'
import { isThreadId } from './t3-cli.ts'
import { setTags } from './tags.ts'
import {
  addComment,
  attachMedia,
  boardState,
  createTicket,
  deleteTicket,
  editTicket,
  getTicket,
  moveTicket,
} from './tickets.ts'

/** The routes of the two web listeners. Access is checked before, in access.ts. */
export function humanRoutes(app: App, events: Events): Route[] {
  return [
    route('GET', '/api/state', () => ok(boardState(app, HUMAN))),
    route('GET', '/api/events', ({ req, res }) => {
      if (req.method === 'HEAD') return ok(undefined)
      events.subscribe(res)
      return undefined
    }),

    route('POST', '/api/tickets', async ({ body }) => {
      const fields = await body()
      return created(
        createTicket(app, HUMAN, {
          clientId: clientIdField(fields),
          projectId: requiredText(fields, 'projectId', 200),
          title: lineField(fields, 'title', LIMITS.title),
          description: optionalText(fields, 'description', LIMITS.description) ?? '',
          status: statusValue(fields.status ?? 'todo'),
          tags: listField(fields, 'tags', LIMITS.tagsPerRequest),
          mediaIds: mediaIdsField(fields),
          claim: false,
        }),
      )
    }),
    route('GET', '/api/tickets/:key', ({ params }) => ok(getTicket(app, HUMAN, params[0]!))),
    route('PATCH', '/api/tickets/:key', async ({ params, body }) =>
      ok(editTicket(app, HUMAN, params[0]!, ticketChanges(await body()))),
    ),
    route('DELETE', '/api/tickets/:key', ({ params, query }) => {
      deleteTicket(app, HUMAN, params[0]!, query.get('force') === '1')
      return noContent()
    }),
    route('POST', '/api/tickets/:key/move', async ({ params, body }) => {
      const fields = await body()
      const before = fields.before === null ? null : optionalText(fields, 'before', 100)
      return ok(moveTicket(app, HUMAN, params[0]!, { status: statusValue(fields.status), before }))
    }),
    route('PUT', '/api/tickets/:key/tags', async ({ params, body }) =>
      ok(setTags(app, HUMAN, params[0]!, listField(await body(), 'tags', LIMITS.tagsPerRequest))),
    ),
    route('POST', '/api/tickets/:key/comments', async ({ params, body }) => {
      const fields = await body()
      return created(
        addComment(app, HUMAN, params[0]!, {
          clientId: clientIdField(fields),
          body: optionalText(fields, 'body', LIMITS.comment) ?? '',
          mediaIds: mediaIdsField(fields),
        }),
      )
    }),
    route('POST', '/api/tickets/:key/media', async ({ params, body }) =>
      ok(attachMedia(app, HUMAN, params[0]!, mediaIdsField(await body()))),
    ),

    route('GET', '/api/projects/:id/threads', async ({ params }) => ok(await projectThreads(app, params[0]!))),
    route('PUT', '/api/projects/:id/orchestrator', async ({ params, body }) =>
      ok(await setOrchestrator(app, HUMAN, params[0]!, threadIdField(await body()))),
    ),

    route('POST', '/api/media', async ({ req }) => created(await uploadMedia(app, HUMAN, req))),
    route('DELETE', '/api/media/:id', ({ params }) => {
      deleteMedia(app, HUMAN, params[0]!)
      return noContent()
    }),
    route('GET', '/media/:id', async ({ req, res, params, query }) => {
      await sendMedia(app, req, res, params[0]!, query.get('download') === '1')
      return undefined
    }),
    route('GET', '/media/:id/preview', async ({ req, res, params }) => {
      await sendPreview(app, req, res, params[0]!)
      return undefined
    }),

    route('GET', '/api/questions', ({ query }) =>
      ok(listQuestions(app, HUMAN, { status: questionStatus(query), projectId: null })),
    ),
    route('GET', '/api/questions/:key', ({ params }) => ok(getQuestion(app, HUMAN, params[0]!))),
    route('POST', '/api/questions/:key/answer', async ({ params, body }) =>
      ok(answerQuestion(app, HUMAN, params[0]!, answerField(await body()))),
    ),
    route('DELETE', '/api/questions/:key', ({ params, query }) => {
      deleteQuestion(app, HUMAN, params[0]!, query.get('force') === '1')
      return noContent()
    }),

    route('GET', '/api/notifications', () => ok(listNotifications(app))),
    route('POST', '/api/notifications/read', async ({ body }) =>
      ok(readNotifications(app, HUMAN, notificationIds(await body()))),
    ),
    route('DELETE', '/api/notifications', () => ok(deleteAllNotifications(app, HUMAN))),
    route('DELETE', '/api/notifications/:id', (call) => ok(deleteNotification(app, HUMAN, numberParam(call)))),

    route('POST', '/api/deliveries/:id/retry', (call) => ok(retryDelivery(app, HUMAN, numberParam(call)))),
    route('POST', '/api/deliveries/:id/resolve', (call) => ok(resolveDelivery(app, HUMAN, numberParam(call)))),
  ]
}

export function ticketChanges(fields: Fields): { title?: string; description?: string } {
  const changes: { title?: string; description?: string } = {}
  if (fields.title !== undefined) changes.title = lineField(fields, 'title', LIMITS.title)
  if (fields.description !== undefined) changes.description = textField(fields, 'description', LIMITS.description)
  return changes
}

export function questionStatus(query: URLSearchParams): QuestionStatus | null {
  const value = query.get('status')
  if (value === null || value === 'open' || value === 'answered' || value === 'withdrawn') return value
  throw badRequest('The status must be one of open, answered, withdrawn')
}

function threadIdField(fields: Fields): string | null {
  if (fields.threadId === null) return null
  const threadId = textField(fields, 'threadId', 1000)
  if (!isThreadId(threadId)) throw badRequest('This is not a T3 thread id')
  return threadId
}

function answerField(fields: Fields): { option: number } | { text: string } {
  const option = optionalIndex(fields, 'option')
  const hasText = fields.text !== undefined
  if ((option === undefined) === !hasText) throw badRequest('Send exactly one of "option" and "text"')
  return option === undefined ? { text: requiredText(fields, 'text', LIMITS.answer) } : { option }
}

function notificationIds(fields: Fields): number[] | 'all' {
  if (fields.all === true && fields.ids === undefined) return 'all'
  const ids = fields.ids
  if (fields.all !== undefined || !Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id))) {
    throw badRequest('Send either "ids" as a list of numbers or "all": true')
  }
  return ids as number[]
}

function numberParam({ params }: Call): number {
  if (!/^\d{1,15}$/.test(params[0]!)) throw notFound('Not found')
  return Number(params[0])
}

